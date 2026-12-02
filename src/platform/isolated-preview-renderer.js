import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { launchBrowser } from "../browser.js";
import { previewContentSecurityPolicy } from "../security/preview-policy.js";

const SESSION_ID_RE = /^[a-f0-9]{32}$/;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_ASSET_BYTES = 128 * 1024 * 1024;
const MAX_INFO_URL_CHARS = 2048;
const MAX_INFO_TITLE_CHARS = 240;
const MAX_PENDING_SESSION_OPERATIONS = 8;
const MIN_FRAME_INTERVAL_MS = 250;
const IDLE_TIMEOUT_MS = 15 * 60_000;
const MIME_TYPES = new Map([
  [".avif", "image/avif"],
  [".css", "text/css; charset=utf-8"],
  [".gif", "image/gif"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".mp3", "audio/mpeg"],
  [".mp4", "video/mp4"],
  [".otf", "font/otf"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".ttf", "font/ttf"],
  [".txt", "text/plain; charset=utf-8"],
  [".wasm", "application/wasm"],
  [".webm", "video/webm"],
  [".webp", "image/webp"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".xml", "application/xml; charset=utf-8"],
]);

function json(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    "cache-control": "no-store",
    "content-length": String(body.length),
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function safeRelativePath(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048 || raw.includes("\0")) return null;
  let decoded;
  try {
    decoded = raw.split("/").map((segment) => decodeURIComponent(segment)).join("/");
  } catch {
    return null;
  }
  if (
    decoded.startsWith("/") ||
    decoded.includes("\\") ||
    decoded.split("/").some((segment) => !segment || segment === "." || segment === "..")
  ) return null;
  return decoded;
}

function contentFile(root, relative) {
  const safe = safeRelativePath(relative);
  if (!safe) return null;
  try {
    const candidate = path.resolve(root, safe);
    if (!isWithin(root, candidate)) return null;
    const real = fs.realpathSync(candidate);
    if (!isWithin(root, real)) return null;
    const stat = fs.statSync(real);
    if (!stat.isFile() || stat.size > MAX_ASSET_BYTES) return null;
    return { file: real, stat };
  } catch {
    return null;
  }
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("request body too large"), { statusCode: 413 });
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("object required");
    return value;
  } catch {
    throw Object.assign(new Error("invalid JSON body"), { statusCode: 400 });
  }
}

function viewportFrom(value) {
  const width = Number(value?.width ?? 1280);
  const height = Number(value?.height ?? 720);
  if (
    !Number.isInteger(width) || width < 320 || width > 1920 ||
    !Number.isInteger(height) || height < 240 || height > 1440
  ) throw Object.assign(new Error("preview viewport is outside supported bounds"), { statusCode: 400 });
  return { width, height };
}

function inputPoint(value, viewport) {
  const x = Number(value?.x);
  const y = Number(value?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw Object.assign(new Error("pointer coordinates are invalid"), { statusCode: 400 });
  return {
    x: Math.max(0, Math.min(viewport.width - 1, x)),
    y: Math.max(0, Math.min(viewport.height - 1, y)),
  };
}

function modifiersFrom(value) {
  const allowed = new Set(["Alt", "Control", "Meta", "Shift"]);
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 4 || value.some((modifier) => !allowed.has(modifier))) {
    throw Object.assign(new Error("keyboard modifiers are invalid"), { statusCode: 400 });
  }
  return [...new Set(value)];
}

function enqueueSessionOperation(session, operation) {
  if (session.pendingOperations >= MAX_PENDING_SESSION_OPERATIONS) {
    throw Object.assign(new Error("preview session is busy"), { statusCode: 429 });
  }
  session.pendingOperations++;
  const result = session.serial.then(operation);
  session.serial = result
    .then(() => undefined, () => undefined)
    .finally(() => { session.pendingOperations--; });
  return result;
}

async function dispatchInput(session, event) {
  const { page, viewport } = session;
  switch (event.type) {
    case "mousemove": {
      const point = inputPoint(event, viewport);
      await page.mouse.move(point.x, point.y);
      return;
    }
    case "pointerdown":
    case "pointerup": {
      const point = inputPoint(event, viewport);
      const button = ["left", "middle", "right"].includes(event.button) ? event.button : "left";
      await page.mouse.move(point.x, point.y);
      if (event.type === "pointerdown") await page.mouse.down({ button, modifiers: modifiersFrom(event.modifiers) });
      else await page.mouse.up({ button, modifiers: modifiersFrom(event.modifiers) });
      return;
    }
    case "click": {
      const point = inputPoint(event, viewport);
      const button = ["left", "middle", "right"].includes(event.button) ? event.button : "left";
      const clickCount = event.clickCount === 2 ? 2 : 1;
      await page.mouse.click(point.x, point.y, {
        button,
        clickCount,
        modifiers: modifiersFrom(event.modifiers),
      });
      return;
    }
    case "wheel": {
      const point = inputPoint(event, viewport);
      const deltaX = Number(event.deltaX || 0);
      const deltaY = Number(event.deltaY || 0);
      if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY) || Math.abs(deltaX) > 2000 || Math.abs(deltaY) > 2000) {
        throw Object.assign(new Error("wheel delta is outside supported bounds"), { statusCode: 400 });
      }
      await page.mouse.move(point.x, point.y);
      await page.mouse.wheel(deltaX, deltaY);
      return;
    }
    case "key": {
      if (typeof event.key !== "string" || event.key.length === 0 || event.key.length > 40 || /[\r\n]/.test(event.key)) {
        throw Object.assign(new Error("key is invalid"), { statusCode: 400 });
      }
      const key = event.key === " " ? "Space" : event.key;
      await page.keyboard.press(key, { modifiers: modifiersFrom(event.modifiers) });
      return;
    }
    case "text": {
      if (typeof event.text !== "string" || event.text.length > 1000) {
        throw Object.assign(new Error("text input is invalid"), { statusCode: 400 });
      }
      await page.keyboard.insertText(event.text);
      return;
    }
    default:
      throw Object.assign(new Error("preview input type is unsupported"), { statusCode: 400 });
  }
}

async function pickElement(session, body) {
  const point = inputPoint(body, session.viewport);
  return session.page.evaluate(({ x, y }) => {
    const element = document.elementFromPoint(x, y);
    if (!element || element === document.documentElement || element === document.body) return null;
    const cssEscape = (value) => CSS.escape(value);
    const parts = [];
    let current = element;
    while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.documentElement) {
      let part = current.localName;
      if (current.id) {
        part = `#${cssEscape(current.id)}`;
        parts.unshift(part);
        break;
      }
      const classes = [...current.classList].slice(0, 2);
      if (classes.length) part += classes.map((name) => `.${cssEscape(name)}`).join("");
      const parent = current.parentElement;
      if (parent) {
        const sameTag = [...parent.children].filter((child) => child.localName === current.localName);
        if (sameTag.length > 1) part += `:nth-of-type(${sameTag.indexOf(current) + 1})`;
      }
      parts.unshift(part);
      current = parent;
    }
    return {
      selector: parts.join(" > ").slice(0, 500),
      info: {
        tag: element.localName.slice(0, 80),
        classes: String(element.className?.baseVal ?? element.className ?? "").slice(0, 240),
        text: String(element.innerText || element.textContent || "").trim().replace(/\s+/g, " ").slice(0, 120),
      },
    };
  }, point);
}

function serveSessionFile(session, req, res) {
  const url = new URL(req.url || "/", session.origin);
  if (url.origin !== session.origin) {
    res.writeHead(404, { "content-length": "0" });
    res.end();
    return;
  }
  const relativePath = url.pathname.startsWith(session.pathPrefix)
    ? url.pathname.slice(session.pathPrefix.length)
    : url.pathname.replace(/^\/+/, "");
  let relative = relativePath;
  if (!relative) relative = "index.html";
  const asset = contentFile(session.root, relative);
  if (!asset) {
    res.writeHead(404, { "content-length": "0", "x-content-type-options": "nosniff" });
    res.end();
    return;
  }

  const headers = {
    "cache-control": "no-store",
    "content-length": String(asset.stat.size),
    "content-type": MIME_TYPES.get(path.extname(asset.file).toLowerCase()) || "application/octet-stream",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  };
  // CSP sandboxing gives the preview an opaque origin. Chromium therefore
  // treats its local font loads as cross-origin and requires an anonymous CORS
  // response, even though the font shares the preview's loopback host. Grant
  // only the opaque origin used by these sandboxed preview documents.
  if (/\.(?:woff2?|ttf|otf)$/i.test(asset.file)) {
    headers["access-control-allow-origin"] = "null";
  }
  if (/\.html?$/i.test(asset.file)) {
    headers["content-security-policy"] = previewContentSecurityPolicy({
      host: `127.0.0.1:${session.port}`,
      pathSegments: ["preview", session.id],
      originWideResources: true,
    });
  }
  res.writeHead(200, headers);
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  fs.createReadStream(asset.file).on("error", () => res.destroy()).pipe(res);
}

async function listenLoopback(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("preview content server did not bind to loopback");
  return address.port;
}

async function closeHttpServer(server) {
  if (!server?.listening) return;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}

export async function startIsolatedPreviewRenderer({
  socketPath = process.env.CLONER_PREVIEW_RENDERER_SOCKET || path.join(os.tmpdir(), "cloner-preview-renderer.sock"),
  contentRoot = process.env.CLONER_PREVIEW_CONTENT_ROOT || path.join(process.cwd(), "preview-content"),
  maxSessions = 4,
  idleTimeoutMs = IDLE_TIMEOUT_MS,
  browserFactory = launchBrowser,
} = {}) {
  if (typeof socketPath !== "string" || socketPath.length === 0) throw new TypeError("preview renderer socket path is required");
  const canonicalContentRoot = path.resolve(contentRoot);
  fs.mkdirSync(canonicalContentRoot, { recursive: true });
  const rootReal = fs.realpathSync(canonicalContentRoot);
  const browser = await browserFactory({
    headless: true,
    launch: { args: ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] },
  });
  const sessions = new Map();
  const creatingSessions = new Set();
  let closed = false;

  async function destroySession(id) {
    const session = sessions.get(id);
    if (!session) return false;
    sessions.delete(id);
    await session.context.close().catch(() => {});
    await closeHttpServer(session.server);
    return true;
  }

  async function createSession(body) {
    const { sessionId } = body;
    if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
      throw Object.assign(new Error("preview session id is invalid"), { statusCode: 400 });
    }
    if (sessions.has(sessionId) || creatingSessions.has(sessionId)) {
      throw Object.assign(new Error("preview session already exists"), { statusCode: 409 });
    }
    if (sessions.size + creatingSessions.size >= maxSessions) {
      throw Object.assign(new Error("preview renderer is at capacity"), { statusCode: 429 });
    }
    creatingSessions.add(sessionId);
    try {
      return await createReservedSession(body);
    } finally {
      creatingSessions.delete(sessionId);
    }
  }

  async function createReservedSession(body) {
    const { sessionId } = body;
    const inputRoot = typeof body.contentPath === "string" ? path.resolve(body.contentPath) : "";
    let root;
    try {
      root = fs.realpathSync(inputRoot);
    } catch {
      throw Object.assign(new Error("preview content is unavailable"), { statusCode: 404 });
    }
    if (!isWithin(rootReal, root) || path.basename(root) !== sessionId || !fs.statSync(root).isDirectory()) {
      throw Object.assign(new Error("preview content path is outside its session directory"), { statusCode: 400 });
    }

    const entry = typeof body.entry === "string" ? body.entry : "index.html";
    const initialFile = contentFile(root, entry);
    if (!initialFile || !/\.html?$/i.test(initialFile.file)) {
      throw Object.assign(new Error("preview entry HTML is unavailable"), { statusCode: 404 });
    }
    const viewport = viewportFrom(body.viewport);
    let session = null;
    const server = http.createServer((req, res) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { allow: "GET, HEAD", "content-length": "0" });
        res.end();
        return;
      }
      if (!session) {
        res.writeHead(503, { "content-length": "0" });
        res.end();
        return;
      }
      serveSessionFile(session, req, res);
    });
    const port = await listenLoopback(server);
    const pathPrefix = `/preview/${sessionId}/`;
    const origin = `http://127.0.0.1:${port}`;
    const entryPath = entry.split(/[\\/]/).map(encodeURIComponent).join("/");
    let context = null;
    try {
      context = await browser.newContext({
        viewport,
        ignoreHTTPSErrors: false,
        serviceWorkers: "block",
      });
      await context.addInitScript(() => {
        for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection"]) {
          Object.defineProperty(globalThis, name, {
            configurable: false,
            enumerable: false,
            writable: false,
            value: undefined,
          });
        }
      });
      const page = await context.newPage();
      const webRtcUnavailable = await page.evaluate(() =>
        typeof globalThis.RTCPeerConnection === "undefined" &&
        typeof globalThis.webkitRTCPeerConnection === "undefined"
      );
      if (!webRtcUnavailable) throw new Error("WebRTC is available in an isolated preview context");
      session = {
        id: sessionId,
        root,
        viewport,
        server,
        port,
        origin,
        pathPrefix,
        context,
        page,
        lastUsedAt: Date.now(),
        serial: Promise.resolve(),
        pendingOperations: 0,
        frameInFlight: false,
        lastFrameAt: null,
      };
      await context.route("**/*", async (route) => {
        let requestUrl;
        try { requestUrl = new URL(route.request().url()); } catch {
          await route.abort("blockedbyclient");
          return;
        }
        if (requestUrl.origin === origin) {
          await route.continue();
          return;
        }
        if (route.request().isNavigationRequest()) {
          await route.fulfill({
            status: 200,
            contentType: "text/html; charset=utf-8",
            headers: { "x-content-type-options": "nosniff" },
            body: "<!doctype html><title>Navigation blocked</title><p>This preview is limited to its captured files.</p>",
          });
          return;
        }
        await route.abort("blockedbyclient");
      });
      await page.routeWebSocket("**/*", (webSocketRoute) => {
        webSocketRoute.close({ code: 1008, reason: "WebSocket access is disabled in preview" });
      });
      await page.goto(`${origin}${pathPrefix}${entryPath}`, {
        waitUntil: "domcontentloaded",
        timeout: 15_000,
      });
      sessions.set(sessionId, session);
      return { sessionId, width: viewport.width, height: viewport.height };
    } catch (error) {
      await context?.close().catch(() => {});
      await closeHttpServer(server);
      throw Object.assign(new Error("preview page could not be rendered"), { statusCode: 422, cause: error });
    }
  }

  function getSession(id) {
    if (typeof id !== "string" || !SESSION_ID_RE.test(id)) return null;
    const session = sessions.get(id);
    if (session) session.lastUsedAt = Date.now();
    return session || null;
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url || "/", "http://preview-renderer.internal");
      if (url.pathname === "/healthz" && req.method === "GET") {
        json(res, 200, { ok: true, sessions: sessions.size });
        return;
      }
      if (url.pathname === "/sessions" && req.method === "DELETE") {
        await Promise.all([...sessions.keys()].map((id) => destroySession(id)));
        json(res, 200, { ok: true, closed: true });
        return;
      }
      if (url.pathname === "/sessions" && req.method === "POST") {
        const body = await readJson(req);
        json(res, 201, await createSession(body));
        return;
      }
      const match = url.pathname.match(/^\/sessions\/([a-f0-9]{32})(?:\/(frame|input|pick|info))?$/);
      if (!match) {
        json(res, 404, { error: "not found" });
        return;
      }
      const [, id, rawAction] = match;
      if (!rawAction && req.method === "DELETE") {
        json(res, 200, { ok: await destroySession(id) });
        return;
      }
      const action = rawAction || "info";
      const session = getSession(id);
      if (!session) {
        json(res, 404, { error: "preview session not found" });
        return;
      }
      if (action === "frame" && req.method === "GET") {
        const now = performance.now();
        if (session.frameInFlight ||
            (session.lastFrameAt !== null && now - session.lastFrameAt < MIN_FRAME_INTERVAL_MS)) {
          json(res, 429, { error: "preview frame capture is busy or rate limited" });
          return;
        }
        session.frameInFlight = true;
        session.lastFrameAt = now;
        let frame;
        try {
          frame = await enqueueSessionOperation(session, () =>
            session.page.screenshot({ type: "jpeg", quality: 72, timeout: 12_000, animations: "disabled" })
          );
        } finally {
          session.frameInFlight = false;
        }
        res.writeHead(200, {
          "cache-control": "no-store, max-age=0",
          "content-length": String(frame.length),
          "content-type": "image/jpeg",
          "x-content-type-options": "nosniff",
          "x-preview-height": String(session.viewport.height),
          "x-preview-width": String(session.viewport.width),
        });
        res.end(frame);
        return;
      }
      if (action === "input" && req.method === "POST") {
        const event = await readJson(req);
        const operation = enqueueSessionOperation(session, () => dispatchInput(session, event));
        await operation;
        json(res, 200, { ok: true });
        return;
      }
      if (action === "pick" && req.method === "POST") {
        const body = await readJson(req);
        const operation = enqueueSessionOperation(session, () => pickElement(session, body));
        const picked = await operation;
        json(res, 200, { picked });
        return;
      }
      if (action === "info" && req.method === "GET") {
        const [pageUrl, pageTitle] = await Promise.all([
          session.page.evaluate((maxChars) => location.href.slice(0, maxChars), MAX_INFO_URL_CHARS).catch(() => ""),
          session.page.evaluate((maxChars) => document.title.slice(0, maxChars), MAX_INFO_TITLE_CHARS).catch(() => ""),
        ]);
        json(res, 200, {
          width: session.viewport.width,
          height: session.viewport.height,
          url: String(pageUrl || "").slice(0, MAX_INFO_URL_CHARS),
          title: String(pageTitle || "").slice(0, MAX_INFO_TITLE_CHARS),
        });
        return;
      }
      json(res, 405, { error: "method not allowed" });
    })().catch((error) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      json(res, Number(error?.statusCode) || 500, {
        error: error?.statusCode && error.statusCode < 500
          ? String(error.message || "bad request").slice(0, 160)
          : "preview renderer request failed",
      });
    });
  });

  try {
    if (process.platform !== "win32") {
      fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
      try {
        const prior = fs.lstatSync(socketPath);
        if (!prior.isSocket()) throw new Error("preview renderer socket path is occupied by a non-socket file");
        await new Promise((resolve, reject) => {
          const probe = http.get({ socketPath, path: "/healthz" }, (res) => {
            res.resume();
            res.once("end", () => reject(new Error("another preview renderer is already listening")));
          });
          probe.once("error", (error) => {
            if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve();
            else reject(error);
          });
        });
        fs.unlinkSync(socketPath);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    if (process.platform !== "win32") fs.chmodSync(socketPath, 0o600);
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }

  const reaper = setInterval(() => {
    const expired = [...sessions.values()]
      .filter((session) => Date.now() - session.lastUsedAt > idleTimeoutMs)
      .map((session) => session.id);
    for (const id of expired) void destroySession(id);
  }, Math.min(60_000, Math.max(1000, Math.floor(idleTimeoutMs / 4))));
  reaper.unref();

  return {
    socketPath,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(reaper);
      await Promise.all([...sessions.keys()].map((id) => destroySession(id)));
      await closeHttpServer(server);
      await browser.close().catch(() => {});
      if (process.platform !== "win32") {
        try {
          if (fs.lstatSync(socketPath).isSocket()) fs.unlinkSync(socketPath);
        } catch {}
      }
    },
  };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  const renderer = await startIsolatedPreviewRenderer();
  console.log(`[preview-renderer] listening on private socket ${renderer.socketPath}`);
  const stop = () => { void renderer.close().finally(() => process.exit(0)); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
