#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-preview-api-"));
const SOCKET_PATH = process.platform === "win32"
  ? `\\\\.\\pipe\\cloner-preview-api-${process.pid}-${randomBytes(4).toString("hex")}`
  : path.join(TEMP_ROOT, "renderer.sock");
const CONTENT_ROOT = path.join(TEMP_ROOT, "preview-content");
const ENV_KEYS = ["DATABASE_URL", "PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "PGCONNECT_TIMEOUT", "REDIS_URL", "CLONER_REDIS_URL", "CLONER_QUEUE_BACKEND"];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
let renderer = null;
let platform = null;
let closePool = null;
let externalServer = null;
let externalRequests = 0;
let pass = 0;
let fail = 0;

function check(name, condition, detail = "") {
  if (condition) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function urlFor(port, route) {
  return `http://127.0.0.1:${port}${route}`;
}

async function main() {
  process.chdir(TEMP_ROOT);
  process.env.DATABASE_URL = "postgres://preview-test:preview-test@127.0.0.1:1/preview_test";
  process.env.PGCONNECT_TIMEOUT = "1";
  process.env.CLONER_QUEUE_BACKEND = "memory";
  for (const name of ["PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "REDIS_URL", "CLONER_REDIS_URL"]) delete process.env[name];

  const { startIsolatedPreviewRenderer } = await import(pathToFileURL(path.join(PROJECT, "src/platform/isolated-preview-renderer.js")));
  const { launchBrowser } = await import(pathToFileURL(path.join(PROJECT, "src/browser.js")));
  const rendererClient = await import(pathToFileURL(path.join(PROJECT, "src/platform/preview-renderer-client.js")));
  const { previewTenantScopeMatches } = await import(pathToFileURL(path.join(PROJECT, "src/platform/preview-authorization.js")));
  const tasks = await import(pathToFileURL(path.join(PROJECT, "src/platform/tasks.js")));
  const cloneQueue = await import(pathToFileURL(path.join(PROJECT, "src/queues/clone-queue.js")));
  const database = await import(pathToFileURL(path.join(PROJECT, "src/database/client.js")));
  closePool = database.closePool;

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

  renderer = await startIsolatedPreviewRenderer({
    socketPath: SOCKET_PATH,
    contentRoot: CONTENT_ROOT,
    maxSessions: 4,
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
            return page;
          };
          return context;
        },
        close: () => browser.close(),
      };
    },
  });
  const { startPlatform } = await import(pathToFileURL(path.join(PROJECT, "src/platform/server.js")));
  platform = await startPlatform({
    port: 0,
    previewRendererSocketPath: SOCKET_PATH,
    previewContentRoot: CONTENT_ROOT,
  });
  const base = `http://127.0.0.1:${platform.port}`;

  const task = tasks.createTask({ url: "https://fixture.invalid/", userId: "local" });
  const source = tasks.outDir(task.id);
  fs.mkdirSync(path.join(tasks.taskDir(task.id), "private"), { recursive: true });
  fs.writeFileSync(path.join(tasks.taskDir(task.id), "private", "credential-sentinel.txt"), "PREVIEW_PRIVATE_CANARY");
  fs.writeFileSync(path.join(source, "site.css"), "body{background:#f6f0dc}button{position:absolute;left:30px;top:30px}");
  fs.writeFileSync(path.join(source, ".env.development.js"), "window.secret = 'PREVIEW_ENV_CANARY'");
  fs.writeFileSync(path.join(source, "api-key.js"), "window.secret = 'PREVIEW_FILENAME_CANARY'");
  fs.writeFileSync(path.join(source, "index.html"), `<!doctype html><html><head><title>API Preview Fixture</title><link rel="stylesheet" href="site.css"></head><body>
    <h1 id="headline">Original heading</h1>
    <button onclick="document.querySelector('#headline').textContent='Interaction reached renderer'">Interact</button>
    <script>setTimeout(()=>{location.href=${JSON.stringify(externalUrl)}},1800)</script>
  </body></html>`);

  const createdResponse = await fetch(urlFor(platform.port, `/api/tasks/${encodeURIComponent(task.id)}/preview-session`), {
    method: "POST",
    headers: { origin: base },
  });
  const created = await createdResponse.json();
  check("task owner can create an isolated preview session", createdResponse.status === 201 && /^[a-f0-9]{32}$/.test(created.sessionId));
  if (!created.sessionId) return;

  const orgAJob = { owner: { userId: "owner-a", orgId: "org-a" } };
  check("explicit Org A scope accepts an Org A preview", previewTenantScopeMatches(orgAJob, { userId: "member-a", orgId: "org-a", personal: false }));
  check("explicit Org B scope rejects an Org A preview for a multi-org member", !previewTenantScopeMatches(orgAJob, { userId: "member-a", orgId: "org-b", personal: false }));
  check("explicit org scope rejects a personal preview", !previewTenantScopeMatches({ owner: { userId: "member-a", orgId: null } }, { userId: "member-a", orgId: "org-a", personal: false }));
  check("unscoped preview access leaves ownership checks authoritative", previewTenantScopeMatches(orgAJob, undefined));
  const anonymousOrgCreate = await fetch(urlFor(platform.port, `/api/tasks/${encodeURIComponent(task.id)}/preview-session`), {
    method: "POST",
    headers: { origin: base, "x-org-id": "org-scope-probe" },
  });
  check("preview creation cannot silently ignore an explicit org scope", anonymousOrgCreate.status === 401);

  const sessionRoot = path.join(CONTENT_ROOT, created.sessionId);
  check("preview content copy contains the site entry", fs.existsSync(path.join(sessionRoot, "index.html")));
  check("private credential files are excluded from renderer content",
    !fs.existsSync(path.join(sessionRoot, "private", "credential-sentinel.txt")) &&
    !fs.readFileSync(path.join(sessionRoot, "index.html"), "utf8").includes("PREVIEW_PRIVATE_CANARY"));
  check("credential-shaped executable filenames are excluded from preview content",
    !fs.existsSync(path.join(sessionRoot, ".env.development.js")) &&
    !fs.existsSync(path.join(sessionRoot, "api-key.js")));

  const concurrentSessions = await Promise.all(Array.from({ length: 6 }, async () => {
    const response = await fetch(urlFor(platform.port, `/api/tasks/${encodeURIComponent(task.id)}/preview-session`), {
      method: "POST",
      headers: { origin: base },
    });
    const value = await response.json();
    return { status: response.status, sessionId: value.sessionId || null };
  }));
  const admittedSessions = concurrentSessions.filter((result) => result.status === 201);
  const limitedSessions = concurrentSessions.filter((result) => result.status === 429);
  check("API reserves preview capacity before concurrent content copies",
    admittedSessions.length === 3 && limitedSessions.length === 3);
  for (const session of admittedSessions) {
    const deleted = await fetch(urlFor(platform.port, `/api/preview-sessions/${session.sessionId}`), {
      method: "DELETE",
      headers: { origin: base },
    });
    if (deleted.status !== 200) throw new Error(`failed to clean capacity-test session (${deleted.status})`);
  }

  const frameResponse = await fetch(urlFor(platform.port, `/api/preview-sessions/${created.sessionId}/frame`));
  const firstFrame = Buffer.from(await frameResponse.arrayBuffer());
  check("frame endpoint relays rendered JPEG bytes",
    frameResponse.status === 200 && frameResponse.headers.get("content-type") === "image/jpeg" && firstFrame.length > 1000);
  const anonymousOrgFrame = await fetch(urlFor(platform.port, `/api/preview-sessions/${created.sessionId}/frame`), {
    headers: { "x-org-id": "org-scope-probe" },
  });
  check("preview frame cannot silently ignore an explicit org scope", anonymousOrgFrame.status === 401);

  const rapidFrameResponse = await fetch(urlFor(platform.port, `/api/preview-sessions/${created.sessionId}/frame`));
  await rapidFrameResponse.arrayBuffer();
  check("API preserves sequential frame-rate backpressure", rapidFrameResponse.status, 429);
  await new Promise((resolve) => setTimeout(resolve, 260));

  const concurrentFrames = await Promise.all(Array.from({ length: 4 }, async () => {
    const response = await fetch(urlFor(platform.port, `/api/preview-sessions/${created.sessionId}/frame`));
    await response.arrayBuffer();
    return response.status;
  }));
  check("API preserves renderer frame backpressure status",
    concurrentFrames.filter((status) => status === 200).length === 1 &&
    concurrentFrames.filter((status) => status === 429).length === 3);

  const inputResponse = await fetch(urlFor(platform.port, `/api/preview-sessions/${created.sessionId}/input`), {
    method: "POST",
    headers: { origin: base, "content-type": "application/json" },
    body: JSON.stringify({ type: "click", x: 55, y: 45 }),
  });
  check("same-origin input reaches the renderer", inputResponse.status === 200);
  await new Promise((resolve) => setTimeout(resolve, 260));
  const secondFrameResponse = await fetch(urlFor(platform.port, `/api/preview-sessions/${created.sessionId}/frame`));
  const secondFrame = Buffer.from(await secondFrameResponse.arrayBuffer());
  check("interactive input changes the relayed frame",
    secondFrameResponse.status === 200 && !firstFrame.equals(secondFrame));

  const externalApiResponse = await fetch(urlFor(platform.port, `/api/preview-sessions/${created.sessionId}/input`), {
    method: "POST",
    headers: { origin: base, "content-type": "application/json" },
    body: JSON.stringify({ type: "wheel", x: 1, y: 1, deltaX: 9000, deltaY: 0 }),
  });
  check("renderer rejects out-of-range relayed input", externalApiResponse.status === 400);
  const oversizedBody = await fetch(urlFor(platform.port, `/api/preview-sessions/${created.sessionId}/input`), {
    method: "POST",
    headers: { origin: base, "content-type": "application/json" },
    body: JSON.stringify({ type: "text", text: "x".repeat(10_000) }),
  });
  check("preview input JSON is size-limited before forwarding", oversizedBody.status === 413);

  await new Promise((resolve) => setTimeout(resolve, 2200));
  const rendererInfo = await rendererClient.requestPreviewRendererJson(`/sessions/${created.sessionId}/info`, { socketPath: SOCKET_PATH });
  check("external page navigation is replaced by a local blocked document", rendererInfo.title === "Navigation blocked");
  check("external fixture receives no preview navigation", externalRequests === 0);

  const rawPreview = await fetch(urlFor(platform.port, `/preview/${task.id}/index.html`));
  const rawBody = await rawPreview.text();
  check("legacy artifact URL never returns executable clone HTML",
    rawPreview.status === 410 && !rawBody.includes("API Preview Fixture") && !rawBody.includes("<script"));
  const legacyPreviewLink = await fetch(urlFor(platform.port, `/preview/${task.id}`), { redirect: "manual" });
  check("legacy preview link redirects to the safe final-project viewer",
    legacyPreviewLink.status === 302 && legacyPreviewLink.headers.get("location") === `/pages/final.html?job=${task.id}`);

  const orgJobId = "preview-org-job";
  const orgArtifactRoot = path.join(TEMP_ROOT, "artifacts", "org-a", orgJobId);
  const orgProjectRoot = `${orgArtifactRoot}-project`;
  fs.mkdirSync(orgProjectRoot, { recursive: true });
  fs.writeFileSync(path.join(orgProjectRoot, "index.html"), "<!doctype html><title>Org scoped project</title>");
  const orgEntry = cloneQueue.getCloneQueue().enqueue({
    payload: { url: "https://fixture.invalid/org-project" },
    jobId: orgJobId,
    owner: null,
  });
  orgEntry.artifactsDir = orgArtifactRoot;
  const orgSessionResponse = await fetch(urlFor(platform.port, `/api/tasks/${orgJobId}/preview-session`), {
    method: "POST",
    headers: { origin: base },
  });
  const orgSession = await orgSessionResponse.json();
  check("ownerless loopback preview cannot infer organization identity from an artifact path", orgSessionResponse.status === 404);
  if (orgSession.sessionId) {
    await fetch(urlFor(platform.port, `/api/preview-sessions/${orgSession.sessionId}`), {
      method: "DELETE",
      headers: { origin: base },
    });
  }

  const foreignTask = tasks.createTask({ url: "https://fixture.invalid/private", userId: "another-user" });
  fs.writeFileSync(path.join(tasks.outDir(foreignTask.id), "index.html"), "<!doctype html><title>Private project</title>");
  const foreignResponse = await fetch(urlFor(platform.port, `/api/tasks/${foreignTask.id}/preview-session`), {
    method: "POST",
    headers: { origin: base },
  });
  check("local anonymous caller cannot create a foreign user's preview", foreignResponse.status === 404);

  const deleteResponse = await fetch(urlFor(platform.port, `/api/preview-sessions/${created.sessionId}`), {
    method: "DELETE",
    headers: { origin: base },
  });
  check("preview session deletion succeeds", deleteResponse.status === 200);
  check("session deletion removes the copied content directory", !fs.existsSync(sessionRoot));
  const repeatedDelete = await fetch(urlFor(platform.port, `/api/preview-sessions/${created.sessionId}`), {
    method: "DELETE",
    headers: { origin: base },
  });
  check("preview deletion is idempotent", repeatedDelete.status === 200);
  const missingSession = await rendererClient.requestPreviewRendererJson(`/sessions/${created.sessionId}/info`, { socketPath: SOCKET_PATH })
    .then(() => 200, (error) => error.statusCode);
  check("deleted session is absent from renderer memory", missingSession === 404);
}

try {
  await main();
} catch (error) {
  fail++;
  console.error(`FAIL  preview API harness aborted — ${String(error?.stack || error).slice(0, 1400)}`);
} finally {
  if (platform?.wss) await new Promise((resolve) => platform.wss.close(() => resolve()));
  if (platform?.server?.listening) await new Promise((resolve) => platform.server.close(resolve));
  await renderer?.close().catch(() => {});
  if (externalServer?.listening) await new Promise((resolve) => externalServer.close(resolve));
  await closePool?.().catch(() => {});
  process.chdir(PROJECT);
  try { fs.rmSync(TEMP_ROOT, { recursive: true, force: true }); } catch {}
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

console.log(`\n== isolated preview API: ${pass}/${pass + fail} passed ==`);
process.exitCode = fail ? 1 : 0;
