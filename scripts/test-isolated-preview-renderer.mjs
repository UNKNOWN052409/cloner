#!/usr/bin/env node
import assert from "node:assert/strict";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { startIsolatedPreviewRenderer } from "../src/platform/isolated-preview-renderer.js";
import { launchBrowser } from "../src/browser.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-preview-renderer-"));
const SESSION_ID = randomBytes(16).toString("hex");
const CONTENT_ROOT = path.join(TEMP_ROOT, "content");
const SESSION_ROOT = path.join(CONTENT_ROOT, SESSION_ID);
const WEBRTC_SESSION_ID = randomBytes(16).toString("hex");
const WEBRTC_SESSION_ROOT = path.join(CONTENT_ROOT, WEBRTC_SESSION_ID);
const SOCKET_PATH = process.platform === "win32"
  ? `\\\\.\\pipe\\cloner-preview-test-${process.pid}-${randomBytes(4).toString("hex")}`
  : path.join(TEMP_ROOT, "renderer.sock");
let failures = 0;
let checks = 0;
let renderer = null;
let externalServer = null;
let externalRequests = 0;
let stunServer = null;
let stunPackets = 0;
let turnServer = null;
let turnConnections = 0;
let turnBytes = 0;

function check(name, actual, expected = true) {
  checks++;
  try {
    assert.deepEqual(actual, expected);
    console.log(`PASS  ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL  ${name} — actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)} (${String(error.message).split("\n")[0]})`);
  }
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

function requestFrame(socketPath, sessionId) {
  return new Promise((resolve, reject) => {
    const req = http.get({ socketPath, path: `/sessions/${sessionId}/frame` }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        type: res.headers["content-type"],
        body: Buffer.concat(chunks),
      }));
    });
    req.on("error", reject);
  });
}

async function main() {
  fs.mkdirSync(SESSION_ROOT, { recursive: true });
  fs.mkdirSync(WEBRTC_SESSION_ROOT, { recursive: true });
  externalServer = http.createServer((_req, res) => {
    externalRequests++;
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>External fixture reached</title>");
  });
  await new Promise((resolve, reject) => {
    externalServer.once("error", reject);
    externalServer.listen(0, "127.0.0.1", resolve);
  });
  const externalUrl = `http://127.0.0.1:${externalServer.address().port}/external`;
  stunServer = dgram.createSocket("udp4");
  stunServer.on("message", () => { stunPackets++; });
  await new Promise((resolve, reject) => {
    stunServer.once("error", reject);
    stunServer.bind(0, "127.0.0.1", resolve);
  });
  turnServer = net.createServer((socket) => {
    turnConnections++;
    socket.on("data", (chunk) => { turnBytes += chunk.length; });
  });
  await new Promise((resolve, reject) => {
    turnServer.once("error", reject);
    turnServer.listen(0, "127.0.0.1", resolve);
  });
  const stunUrl = `stun:127.0.0.1:${stunServer.address().port}`;
  const turnUrl = `turn:127.0.0.1:${turnServer.address().port}?transport=tcp`;
  const rtcAttempt = `
    try {
      const Peer = globalThis.RTCPeerConnection || globalThis.webkitRTCPeerConnection;
      if (typeof Peer === "function") {
        const pc = new Peer({ iceServers: [
          { urls: ${JSON.stringify(stunUrl)} },
          { urls: ${JSON.stringify(turnUrl)}, username: "probe", credential: "probe" }
        ] });
        pc.createDataChannel("renderer-egress-probe");
        pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch(() => {});
        setTimeout(() => pc.close(), 2500);
      }
    } catch {}
  `;
  const rtcProbe = `try { document.title = typeof (globalThis.RTCPeerConnection || globalThis.webkitRTCPeerConnection) === "function" ? "WebRTC exposed" : "WebRTC disabled"; } catch { document.title = "WebRTC probe failed"; } ${rtcAttempt}`;
  fs.writeFileSync(path.join(SESSION_ROOT, "site.css"),
    "@font-face{font-family:RendererProbe;src:url(local.ttf) format('truetype')}body{background:rgb(246,240,220);font-family:RendererProbe}#probe{position:absolute;left:32px;top:72px}#fontprobe{position:absolute;left:220px;top:180px}");
  fs.copyFileSync(
    path.join(ROOT, "node_modules", "playwright-core", "lib", "vite", "traceViewer", "codicon.DCmgc-ay.ttf"),
    path.join(SESSION_ROOT, "local.ttf"),
  );
  fs.writeFileSync(path.join(SESSION_ROOT, "index.html"), `<!doctype html>
    <html><head><title>Local Preview</title><link rel="stylesheet" href="site.css"></head>
    <body><h1 id="headline">Original heading</h1><button id="probe" type="button"
      onclick="document.querySelector('#headline').textContent='Interaction reached renderer'">Interact</button>
      <button id="title-probe" type="button" style="position:absolute;left:220px;top:180px"
        onclick="document.title='T'.repeat(20000)">Long title</button>
      <button id="font-probe" type="button" style="position:absolute;left:220px;top:300px"
        onclick="new FontFace('Probe','url(local.ttf)').load().then(face=>{document.fonts.add(face);document.title='Font loaded'}).catch(()=>document.title='Font failed')">Load font</button>
      <button id="url-probe" type="button" style="position:absolute;left:220px;top:220px"
        onclick="history.pushState({},'',location.pathname+'?q='+'Q'.repeat(5000))">Long URL</button>
      <script>${rtcAttempt};setTimeout(()=>{location.href=${JSON.stringify(externalUrl)}},8000)</script>
    </body></html>`);
  fs.writeFileSync(path.join(WEBRTC_SESSION_ROOT, "index.html"),
    `<!doctype html><title>WebRTC loading</title><script>${rtcProbe}</script>`);

  process.env.CLONER_PREVIEW_RENDERER_SOCKET = SOCKET_PATH;
  process.env.CLONER_PREVIEW_CONTENT_ROOT = CONTENT_ROOT;
  const client = await import("../src/platform/preview-renderer-client.js");
  renderer = await startIsolatedPreviewRenderer({
    socketPath: SOCKET_PATH,
    contentRoot: CONTENT_ROOT,
    maxSessions: 2,
    browserFactory: async (options) => {
      const browser = await launchBrowser(options);
      return {
        async newContext(...args) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          const context = await browser.newContext(...args);
          const newPage = context.newPage.bind(context);
          context.newPage = async (...pageArgs) => {
            const page = await newPage(...pageArgs);
            const screenshot = page.screenshot.bind(page);
            page.screenshot = async (...screenshotArgs) => {
              await new Promise((resolve) => setTimeout(resolve, 50));
              return screenshot(...screenshotArgs);
            };
            const move = page.mouse.move.bind(page.mouse);
            page.mouse.move = async (...moveArgs) => {
              await new Promise((resolve) => setTimeout(resolve, 250));
              return move(...moveArgs);
            };
            return page;
          };
          return context;
        },
        close: () => browser.close(),
      };
    },
  });

  const health = await client.requestPreviewRendererJson("/healthz");
  check("renderer health endpoint is available over its private socket", health.ok);
  const created = await client.requestPreviewRendererJson("/sessions", {
    method: "POST",
    body: {
      sessionId: SESSION_ID,
      contentPath: SESSION_ROOT,
      entry: "index.html",
      viewport: { width: 1280, height: 720 },
    },
  });
  check("renderer creates a bounded session with the requested viewport",
    { sessionId: created.sessionId, width: created.width, height: created.height },
    { sessionId: SESSION_ID, width: 1280, height: 720 });

  const concurrentIds = Array.from({ length: 4 }, () => randomBytes(16).toString("hex"));
  for (const id of concurrentIds) {
    const root = path.join(CONTENT_ROOT, id);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, "index.html"), "<!doctype html><title>capacity fixture</title>");
  }
  const concurrentCreates = await Promise.all(concurrentIds.map(async (id) =>
    client.requestPreviewRendererJson("/sessions", {
      method: "POST",
      body: {
        sessionId: id,
        contentPath: path.join(CONTENT_ROOT, id),
        entry: "index.html",
        viewport: { width: 1280, height: 720 },
      },
    }).then(() => ({ id, status: 201 }), (error) => ({ id, status: error.statusCode || 0 })),
  ));
  const admitted = concurrentCreates.filter((result) => result.status === 201);
  const capacityObserved = {
    admitted: admitted.length,
    rateLimited: concurrentCreates.filter((result) => result.status === 429).length,
  };
  check(
    "concurrent renderer session creation stays within maxSessions",
    capacityObserved,
    { admitted: 1, rateLimited: 3 },
  );
  for (const result of admitted) {
    await client.requestPreviewRendererJson(`/sessions/${result.id}`, { method: "DELETE" });
  }
  for (const id of concurrentIds) fs.rmSync(path.join(CONTENT_ROOT, id), { recursive: true, force: true });

  const initialFrame = await client.requestPreviewRendererJson(`/sessions/${SESSION_ID}/info`);
  check("local preview HTML executes in the isolated renderer", initialFrame.title, "Local Preview");
  check("renderer serves only a loopback session origin", /^http:\/\/127\.0\.0\.1:\d+\/preview\//.test(initialFrame.url));
  const fontResponse = await fetch(new URL("local.ttf", initialFrame.url));
  check("preview font response grants CORS only to opaque documents",
    fontResponse.headers.get("access-control-allow-origin"), "null");
  check("preview font response is non-empty", Number(fontResponse.headers.get("content-length")) > 1000);
  await fontResponse.body?.cancel();
  const imageResponse = await fetch(new URL("site.css", initialFrame.url));
  check("non-font preview responses receive no CORS grant",
    imageResponse.headers.get("access-control-allow-origin"), null);
  await imageResponse.body?.cancel();

  const before = await requestFrame(SOCKET_PATH, SESSION_ID);
  check("renderer returns a real JPEG frame", before.status === 200 && before.type === "image/jpeg" && before.body.length > 1000);

  const rapidFrame = await requestFrame(SOCKET_PATH, SESSION_ID);
  check("renderer rate-limits sequential screenshot polling", rapidFrame.status, 429);
  await new Promise((resolve) => setTimeout(resolve, 260));

  const concurrentFrames = await Promise.all(Array.from({ length: 4 }, () =>
    requestFrame(SOCKET_PATH, SESSION_ID).then((response) => response.status),
  ));
  check("concurrent frame captures are single-flight per session",
    {
      completed: concurrentFrames.filter((status) => status === 200).length,
      rateLimited: concurrentFrames.filter((status) => status === 429).length,
    },
    { completed: 1, rateLimited: 3 });

  const selected = await client.requestPreviewRendererJson(`/sessions/${SESSION_ID}/pick`, {
    method: "POST",
    body: { x: 50, y: 88 },
  });
  check("element picker returns a bounded selector and summary",
    selected.picked?.info?.tag === "button" &&
    typeof selected.picked?.selector === "string" &&
    selected.picked.selector.length > 0 &&
    selected.picked.selector.length <= 500);

  await client.requestPreviewRendererJson(`/sessions/${SESSION_ID}/input`, {
    method: "POST",
    body: { type: "click", x: 250, y: 320 },
  });
  let fontInfo = null;
  for (let attempt = 0; attempt < 15; attempt++) {
    fontInfo = await client.requestPreviewRendererJson(`/sessions/${SESSION_ID}/info`);
    if (fontInfo.title === "Font loaded" || fontInfo.title === "Font failed") break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  check("local captured font assets load inside the opaque preview", fontInfo?.title, "Font loaded");
  await client.requestPreviewRendererJson(`/sessions/${SESSION_ID}/input`, {
    method: "POST",
    body: { type: "click", x: 250, y: 190 },
  });
  const boundedInfo = await client.requestPreviewRendererJson(`/sessions/${SESSION_ID}/info`);
  check("renderer bounds clone-controlled title metadata", boundedInfo.title.length, 240);
  await client.requestPreviewRendererJson(`/sessions/${SESSION_ID}/input`, {
    method: "POST",
    body: { type: "click", x: 250, y: 230 },
  });
  const boundedUrlInfo = await client.requestPreviewRendererJson(`/sessions/${SESSION_ID}/info`);
  check("renderer bounds clone-controlled URL metadata", boundedUrlInfo.url.length, 2048);

  await client.requestPreviewRendererJson(`/sessions/${SESSION_ID}/input`, {
    method: "POST",
    body: { type: "click", x: 50, y: 88 },
  });
  await new Promise((resolve) => setTimeout(resolve, 260));
  const after = await requestFrame(SOCKET_PATH, SESSION_ID);
  check("bounded pointer input changes the server-rendered frame",
    after.status === 200 && !before.body.equals(after.body));
  const invalidPoint = await client.requestPreviewRendererJson(`/sessions/${SESSION_ID}/input`, {
    method: "POST",
    body: { type: "wheel", x: 1, y: 1, deltaX: 1e9, deltaY: 0 },
  }).then(() => 200, (error) => error.statusCode);
  check("renderer rejects unbounded pointer deltas", invalidPoint, 400);

  const queuedInputs = await Promise.all(Array.from({ length: 12 }, (_, index) =>
    client.requestPreviewRendererJson(`/sessions/${SESSION_ID}/input`, {
      method: "POST",
      body: { type: "mousemove", x: index + 1, y: 1 },
    }).then(() => 200, (error) => error.statusCode || 0),
  ));
  check("renderer bounds pending page operations under input bursts",
    {
      accepted: queuedInputs.filter((status) => status === 200).length,
      rateLimited: queuedInputs.filter((status) => status === 429).length,
    },
    { accepted: 8, rateLimited: 4 });

  await new Promise((resolve) => setTimeout(resolve, 8200));
  const afterNavigation = await client.requestPreviewRendererJson(`/sessions/${SESSION_ID}/info`);
  check("script-driven navigation is replaced by the local blocked page", afterNavigation.title, "Navigation blocked");
  check("blocked preview navigation sends no request to the external fixture", externalRequests, 0);

  const outsideRoot = await client.requestPreviewRendererJson("/sessions", {
    method: "POST",
    body: {
      sessionId: randomBytes(16).toString("hex"),
      contentPath: TEMP_ROOT,
      entry: "index.html",
    },
  }).then(() => 201, (error) => error.statusCode);
  check("renderer rejects content roots outside its mounted preview volume", outsideRoot, 400);

  const deleted = await client.requestPreviewRendererJson(`/sessions/${SESSION_ID}`, { method: "DELETE" });
  check("renderer closes a session through its private control socket", deleted.ok);
  const missing = await client.requestPreviewRendererJson(`/sessions/${SESSION_ID}/info`)
    .then(() => 200, (error) => error.statusCode);
  check("deleted renderer sessions cannot be reused", missing, 404);

  await client.requestPreviewRendererJson("/sessions", { method: "DELETE" });
  check("renderer can clear orphan sessions during API restart", true);

  const webrtcCreated = await client.requestPreviewRendererJson("/sessions", {
    method: "POST",
    body: {
      sessionId: WEBRTC_SESSION_ID,
      contentPath: WEBRTC_SESSION_ROOT,
      entry: "index.html",
      viewport: { width: 640, height: 480 },
    },
  });
  check("renderer creates a session for the non-HTTP egress probe", webrtcCreated.sessionId, WEBRTC_SESSION_ID);
  await new Promise((resolve) => setTimeout(resolve, 1600));
  const webrtcInfo = await client.requestPreviewRendererJson(`/sessions/${WEBRTC_SESSION_ID}/info`);
  check("renderer disables WebRTC before imported page scripts execute", webrtcInfo.title, "WebRTC disabled");
  check("host-mode renderer sends no STUN UDP packets", stunPackets, 0);
  check("host-mode renderer opens no TURN TCP connection", turnConnections, 0);
  check("host-mode renderer sends no TURN TCP payload", turnBytes, 0);
  await client.requestPreviewRendererJson(`/sessions/${WEBRTC_SESSION_ID}`, { method: "DELETE" });
  fs.rmSync(WEBRTC_SESSION_ROOT, { recursive: true, force: true });
}

try {
  await main();
} catch (error) {
  failures++;
  console.error(`FAIL  renderer harness aborted — ${String(error?.stack || error)}`);
} finally {
  await renderer?.close().catch(() => {});
  if (externalServer?.listening) await new Promise((resolve) => externalServer.close(resolve));
  if (turnServer?.listening) await new Promise((resolve) => turnServer.close(resolve));
  if (stunServer) await new Promise((resolve) => stunServer.close(() => resolve()));
  try { fs.rmSync(TEMP_ROOT, { recursive: true, force: true }); } catch {}
  delete process.env.CLONER_PREVIEW_RENDERER_SOCKET;
  delete process.env.CLONER_PREVIEW_CONTENT_ROOT;
}

console.log(`\n== isolated preview renderer: ${checks - failures}/${checks} passed ==`);
process.exitCode = failures ? 1 : 0;
