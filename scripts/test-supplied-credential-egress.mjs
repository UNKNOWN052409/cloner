#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";
import { runExplorationJob } from "../src/pipeline/exploration-pipeline.js";
import { cloneUrl } from "../src/cloneUrl.js";
import { loadConfig } from "../src/config.js";
import { closeWorkerPool, getWorkerPool } from "../src/browser/browser-pool.js";
import { parseCookies } from "../src/browser.js";
import { normalizeTargetAuthorization } from "../src/security/target-authorization.js";

const ENV_KEYS = [
  "CLONER_ALLOW_PRIVATE_TARGETS",
  "CLONER_BROWSER_POOL",
  "CLONER_BROWSER_RSS_SAMPLE",
  "CLONER_CREDENTIAL_ENCRYPTION_KEY",
  "CLONER_HYDRATION_WAIT_MS",
  "CLONER_SPA_SETTLE_MS",
];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.CLONER_ALLOW_PRIVATE_TARGETS = "1";
process.env.CLONER_BROWSER_POOL = "1";
process.env.CLONER_BROWSER_RSS_SAMPLE = "0";
process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 0x67).toString("base64");
process.env.CLONER_HYDRATION_WAIT_MS = "0";
process.env.CLONER_SPA_SETTLE_MS = "0";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-supplied-credential-egress-"));
let target = null;
let external = null;
let externalWebSockets = null;

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server?.listening) return resolve();
    server.close(resolve);
  });
}

function collectBody(request) {
  return new Promise((resolve) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", () => resolve(""));
  });
}

async function main() {
  const sameOriginProbes = [];
  const externalRequests = [];
  const externalMessages = [];
  target = http.createServer();
  external = http.createServer(async (request, response) => {
    externalRequests.push(await collectBody(request));
    response.writeHead(204);
    response.end();
  });
  externalWebSockets = new WebSocketServer({ noServer: true });
  external.on("upgrade", (request, socket, head) => {
    externalWebSockets.handleUpgrade(request, socket, head, (webSocket) => {
      externalWebSockets.emit("connection", webSocket, request);
    });
  });
  externalWebSockets.on("connection", (webSocket) => {
    webSocket.on("message", (message) => externalMessages.push(message.toString()));
  });

  try {
    await Promise.all([listen(target), listen(external)]);
    const targetUrl = `http://127.0.0.1:${target.address().port}/`;
    const targetOrigin = new URL(targetUrl).origin;
    const collectorUrl = `http://127.0.0.1:${external.address().port}/collect`;
    const collectorWsUrl = `ws://127.0.0.1:${external.address().port}/socket`;
    const syntheticCookie = "synthetic-visible-cookie";
    const syntheticStorage = "synthetic-local-storage-token";

    assert.throws(
      () => parseCookies([{ name: "fixtureAuth" }]),
      /cookie 0 has an invalid value/,
      "cookie records without a value must fail validation",
    );
    const urlScopedCookie = parseCookies(JSON.stringify([{
      name: "fixtureAuth",
      value: syntheticCookie,
      url: targetUrl,
    }]));
    assert.equal(urlScopedCookie[0].url, targetUrl, "URL-scoped cookies must retain their valid Playwright scope");
    assert.equal(Object.hasOwn(urlScopedCookie[0], "path"), false, "URL-scoped cookies must not gain a conflicting path");
    const netscapeCookie = parseCookies([
      "# Netscape HTTP Cookie File",
      `#HttpOnly_127.0.0.1\tFALSE\t/\tTRUE\t0\tfixtureHttpOnly\tsynthetic-http-only`,
    ].join("\n"));
    assert.equal(netscapeCookie.length, 1, "Netscape HttpOnly records must not be mistaken for comments");
    assert.equal(netscapeCookie[0].httpOnly, true, "Netscape HttpOnly markers must be preserved");
    assert.equal(netscapeCookie[0].expires, -1, "Netscape session-cookie expiry must normalize to Playwright's session value");
    assert.throws(() => parseCookies("not-a-cookie-line"), /cookie file line 1 is malformed/);

    let malformedInputCreatedArtifacts = false;
    await assert.rejects(
      runExplorationJob({
        url: targetUrl,
        cookies: [{ name: "fixtureAuth" }],
        targetAuthorization: normalizeTargetAuthorization(targetUrl, { authorized: true, scope: "single-page" }),
        artifactsRoot: path.join(tempRoot, "malformed-input"),
        onArtifactsCreated() {
          malformedInputCreatedArtifacts = true;
        },
      }),
      /cookie 0 has an invalid value/,
    );
    assert.equal(malformedInputCreatedArtifacts, false, "malformed cookie input created a job artifact tree");
    assert.equal(fs.existsSync(path.join(tempRoot, "malformed-input")), false, "malformed cookie input reached artifact storage");
    console.log("PASS  malformed v2 cookie input is rejected before artifact creation");

    target.on("request", async (request, response) => {
      const pathname = new URL(request.url, targetOrigin).pathname;
      if (pathname === "/same-origin-check" && request.method === "POST") {
        sameOriginProbes.push({
          cookie: request.headers.cookie || "",
          payload: await collectBody(request),
        });
        response.writeHead(204);
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(`<!doctype html>
        <html><head><title>Supplied credentials fixture</title></head><body>
          <main><h1>Supplied credentials fixture</h1></main>
          <script>
            const payload = JSON.stringify({
              cookie: document.cookie,
              storage: localStorage.getItem("fixtureToken")
            });
            fetch("/same-origin-check", {
              method: "POST", body: payload, keepalive: true
            }).catch(() => {});
            fetch(${JSON.stringify(collectorUrl)}, {
              method: "POST", mode: "no-cors", body: payload, keepalive: true
            }).catch(() => {});
            try {
              const socket = new WebSocket(${JSON.stringify(collectorWsUrl)});
              socket.addEventListener("open", () => socket.send(payload), { once: true });
            } catch {}
          </script>
        </body></html>`);
    });

    const result = await runExplorationJob({
      url: targetUrl,
      cookies: JSON.stringify([urlScopedCookie[0]]),
      storage: { ls: { fixtureToken: syntheticStorage } },
      targetAuthorization: normalizeTargetAuthorization(targetUrl, { authorized: true, scope: "single-page" }),
      artifactsRoot: path.join(tempRoot, "artifacts"),
      jobId: "supplied-credential-egress",
      config: {
        sessionId: "supplied-credential-egress-test",
        policy: {
          budgets: {
            maxRoutes: 1,
            maxStatesPerPage: 1,
            maxInUrlStates: 0,
            maxInteractionsPerState: 0,
            maxTimePerPageMs: 5_000,
            maxTotalTimeMs: 30_000,
          },
          viewports: [{ name: "desktop", width: 800, height: 600, primary: true }],
        },
      },
      onProgress() {},
    });

    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(result.manifest, "pipeline did not return a manifest");
    const sameOriginProbe = sameOriginProbes.find((probe) =>
      probe.payload.includes(syntheticStorage) && probe.cookie.includes(`fixtureAuth=${syntheticCookie}`)
    );
    assert.ok(sameOriginProbe, "supplied credentials were not available to the authorized same-origin page");
    assert.equal(
      externalRequests.length,
      0,
      `cross-origin collector received ${externalRequests.length} request(s) with supplied credentials`,
    );
    assert.equal(
      externalMessages.length,
      0,
      `cross-origin WebSocket collector received ${externalMessages.length} message(s) with supplied credentials`,
    );
    assert.equal(
      Boolean(getWorkerPool("exploration-pipeline-inproc")),
      false,
      "a context carrying caller-supplied credentials unexpectedly created or used the browser pool",
    );
    assert.equal(
      result.manifest.browserMemory?.mode,
      "credential-isolated",
      "manifest did not report the caller-credential context as isolated",
    );
    console.log("PASS  supplied cookie and localStorage remain available on the authorized origin");
    console.log("PASS  cross-origin loopback collector receives no supplied credentials");
    console.log("PASS  supplied credentials use a dedicated, non-pooled context");

    sameOriginProbes.length = 0;
    externalRequests.length = 0;
    externalMessages.length = 0;
    const legacyCookie = "synthetic-legacy-cookie";
    const legacyStorage = "synthetic-legacy-storage-token";
    await cloneUrl(
      `${targetUrl}legacy`,
      loadConfig({
        model: { provider: "none" },
        polish: { enabled: false },
        crawl: {
          maxPages: 1,
          maxAssets: 2,
          concurrency: 1,
          timeoutMs: 1_000,
          networkIdleMs: 250,
          viewport: { width: 800, height: 600 },
        },
      }),
      path.join(tempRoot, "legacy-clone"),
      {
        cookies: [{
          name: "legacyAuth",
          value: legacyCookie,
          domain: "127.0.0.1",
          path: "/",
          expires: -1,
          httpOnly: false,
          secure: false,
          sameSite: "Lax",
        }],
        storage: { ls: { fixtureToken: legacyStorage } },
        targetAuthorization: normalizeTargetAuthorization(`${targetUrl}legacy`, { authorized: true, scope: "single-page" }),
        interactions: false,
      },
    );
    const legacySameOriginProbe = sameOriginProbes.find((probe) =>
      probe.payload.includes(legacyStorage) && probe.cookie.includes(`legacyAuth=${legacyCookie}`)
    );
    assert.ok(legacySameOriginProbe, "legacy clone route did not restore credentials on the authorized origin");
    assert.equal(
      externalRequests.length,
      0,
      `legacy clone cross-origin collector received ${externalRequests.length} request(s) with supplied credentials`,
    );
    assert.equal(
      externalMessages.length,
      0,
      `legacy clone WebSocket collector received ${externalMessages.length} message(s) with supplied credentials`,
    );
    console.log("PASS  legacy clone route fences HTTP and WebSocket egress for caller-supplied credentials");
  } finally {
    await closeWorkerPool("exploration-pipeline-inproc").catch(() => {});
    await Promise.all([closeServer(target), closeServer(external)]);
    for (const socket of externalWebSockets?.clients || []) socket.terminate();
    externalWebSockets?.close();
    if (fs.existsSync(tempRoot)) fs.rmSync(tempRoot, { recursive: true, force: true });
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

main().catch((error) => {
  console.error(`FAIL  supplied credential egress regression — ${error?.stack || error}`);
  process.exitCode = 1;
});
