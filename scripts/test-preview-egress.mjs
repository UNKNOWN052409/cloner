#!/usr/bin/env node
import assert from "node:assert/strict";
import http from "node:http";
import dgram from "node:dgram";
import net from "node:net";
import { chromium } from "playwright";
import { previewContentSecurityPolicy } from "../src/security/preview-policy.js";

let checks = 0;
let failures = 0;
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

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (predicate()) return true;
    await delay(25);
  }
  return false;
}

let externalRequests = 0;
let localAssetRequests = 0;
let blockedNavigations = 0;
let stunPackets = 0;
let turnConnections = 0;
let turnBytes = 0;
const appRequests = [];
const browserMessages = [];
let browser = null;
let directContext = null;
let routedContext = null;
let rtcContext = null;
let externalServer = null;
let appServer = null;
let stunServer = null;
let turnServer = null;

try {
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

  externalServer = http.createServer((_req, res) => {
    externalRequests++;
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>External fixture reached</title>");
  });
  await new Promise((resolve, reject) => {
    externalServer.once("error", reject);
    externalServer.listen(0, "127.0.0.1", resolve);
  });

  const externalUrl = `http://127.0.0.1:${externalServer.address().port}/navigate`;
  const stunUrl = `stun:127.0.0.1:${stunServer.address().port}`;
  const turnUrl = `turn:127.0.0.1:${turnServer.address().port}?transport=tcp`;
  const pixel = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/xXcAAAAASUVORK5CYII=",
    "base64",
  );

  appServer = http.createServer((req, res) => {
    appRequests.push(req.url);
    const url = new URL(req.url || "/", "http://localhost");
    if (url.pathname === "/parent") {
      const page = url.searchParams.get("page") || "assets";
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><body>
        <iframe id="preview" title="preview" sandbox="allow-scripts"
          src="/preview/job/${encodeURIComponent(page)}.html"></iframe>
        <script>
          addEventListener("message", event => {
            if (event.data?.type === "preview-asset-evidence") {
              document.body.dataset.assetEvidence = JSON.stringify(event.data);
            }
          });
        </script>
      </body>`);
      return;
    }

    if (url.pathname.startsWith("/preview/job/")) {
      const host = req.headers.host;
      res.setHeader("Content-Security-Policy", previewContentSecurityPolicy({
        host,
        pathSegments: ["preview", "job"],
      }));
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Content-Type-Options", "nosniff");

      if (url.pathname === "/preview/job/assets.html") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html>
          <link rel="stylesheet" href="/preview/job/site.css">
          <img id="local-image" src="/preview/job/pixel.png">
          <p id="local-style">captured local assets</p>
          <script>
            const report = () => parent.postMessage({
              type: "preview-asset-evidence",
              imageWidth: document.querySelector("#local-image").naturalWidth,
              color: getComputedStyle(document.querySelector("#local-style")).color
            }, "*");
            document.querySelector("#local-image").addEventListener("load", report);
            setTimeout(report, 150);
          </script>`);
        return;
      }
      if (url.pathname === "/preview/job/site.css") {
        localAssetRequests++;
        res.writeHead(200, { "content-type": "text/css" });
        res.end("#local-style { color: rgb(4, 5, 6); }");
        return;
      }
      if (url.pathname === "/preview/job/pixel.png") {
        localAssetRequests++;
        res.writeHead(200, { "content-type": "image/png" });
        res.end(pixel);
        return;
      }
      if (url.pathname === "/preview/job/navigation.html") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><script>
          setTimeout(() => { location.href = ${JSON.stringify(externalUrl)}; }, 150);
        </script>`);
        return;
      }
      if (url.pathname === "/preview/job/webrtc.html") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><script>
          try {
            const pc = new RTCPeerConnection({
              iceServers: [
                { urls: ${JSON.stringify(stunUrl)} },
                { urls: ${JSON.stringify(turnUrl)}, username: "probe", credential: "probe" }
              ]
            });
            pc.createDataChannel("egress-probe");
            pc.createOffer().then(offer => pc.setLocalDescription(offer));
          } catch {}
        </script>`);
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve, reject) => {
    appServer.once("error", reject);
    appServer.listen(0, "127.0.0.1", resolve);
  });

  const appOrigin = `http://127.0.0.1:${appServer.address().port}`;
  browser = await chromium.launch({ headless: true });

  // Baseline: the platform's real user-browser posture uses an iframe sandbox
  // and response CSP, but the page itself can still navigate its own frame.
  directContext = await browser.newContext();
  const directPage = await directContext.newPage();
  directPage.on("console", (message) => browserMessages.push(message.text()));
  directPage.on("requestfailed", (request) => browserMessages.push(`requestfailed ${request.url()} ${request.failure()?.errorText || ""}`));
  await directPage.goto(`${appOrigin}/parent?page=navigation`);
  check(
    "script navigation reaches the external fixture without browser-level routing",
    await waitFor(() => externalRequests === 1),
  );

  // A server-managed Playwright context can block/replace that navigation
  // while continuing to load the preview's own captured resources.
  routedContext = await browser.newContext({ serviceWorkers: "block" });
  await routedContext.route("**/*", async (route) => {
    let requestUrl;
    try { requestUrl = new URL(route.request().url()); } catch {
      await route.abort("blockedbyclient");
      return;
    }
    if (
      requestUrl.origin === appOrigin &&
      (requestUrl.pathname === "/parent" || requestUrl.pathname.startsWith("/preview/job/"))
    ) {
      await route.continue();
      return;
    }
    if (route.request().isNavigationRequest()) {
      blockedNavigations++;
      await route.fulfill({
        status: 200,
        contentType: "text/html",
        body: "<!doctype html><title>Blocked preview navigation</title><p>External navigation blocked.</p>",
      });
      return;
    }
    await route.abort("blockedbyclient");
  });
  const routedPage = await routedContext.newPage();
  routedPage.on("console", (message) => browserMessages.push(message.text()));
  routedPage.on("requestfailed", (request) => browserMessages.push(`requestfailed ${request.url()} ${request.failure()?.errorText || ""}`));
  await routedPage.goto(`${appOrigin}/parent?page=assets`);
  const assetEvidenceReceived = await routedPage.waitForFunction(
    () => !!document.body.dataset.assetEvidence,
    null,
    { timeout: 5000 },
  ).then(() => true, () => false);
  const assetEvidence = assetEvidenceReceived
    ? await routedPage.evaluate(() => JSON.parse(document.body.dataset.assetEvidence))
    : null;
  check("browser-managed preview keeps its captured local image", assetEvidence?.imageWidth, 1);
  check("browser-managed preview keeps its captured local stylesheet", assetEvidence?.color, "rgb(4, 5, 6)");
  check("local CSS and image are served through the controlled route", localAssetRequests, 2);
  const externalBeforeRoutedNavigation = externalRequests;
  await routedPage.evaluate(() => {
    document.querySelector("#preview").src = "/preview/job/navigation.html";
  });
  check("browser-managed route intercepts the external navigation",
    await waitFor(() => blockedNavigations === 1));
  check("intercepted navigation sends no request to the external fixture",
    externalRequests, externalBeforeRoutedNavigation);

  // Direct STUN/TURN traffic is outside HTTP request routing and CSP
  // connect-src. Keep this loopback-only: packet receipt proves the bypass
  // without sending any probe traffic to the public Internet.
  rtcContext = await browser.newContext();
  const rtcPage = await rtcContext.newPage();
  await rtcPage.goto(`${appOrigin}/parent?page=webrtc`);
  check("sandboxed preview sends STUN UDP outside CSP and HTTP routing",
    await waitFor(() => stunPackets > 0, 4000));
  check("sandboxed preview opens a TURN-over-TCP connection outside CSP and HTTP routing",
    await waitFor(() => turnConnections > 0 && turnBytes > 0, 4000));
} catch (error) {
  failures++;
  console.error(`FAIL  preview egress probe aborted — ${String(error?.stack || error)}`);
} finally {
  await rtcContext?.close().catch(() => {});
  await routedContext?.close().catch(() => {});
  await directContext?.close().catch(() => {});
  await browser?.close().catch(() => {});
  if (appServer) await new Promise((resolve) => appServer.close(resolve));
  if (externalServer) await new Promise((resolve) => externalServer.close(resolve));
  if (turnServer) await new Promise((resolve) => turnServer.close(resolve));
  if (stunServer) await new Promise((resolve) => stunServer.close(resolve));
}

console.log(`\n== preview egress boundary probe: ${checks - failures}/${checks} observations passed ==`);
if (failures) {
  console.log(JSON.stringify({
    externalRequests,
    localAssetRequests,
    blockedNavigations,
    stunPackets,
    turnConnections,
    turnBytes,
    appRequests,
    browserMessages,
    directFrames: directContext ? directContext.pages()[0]?.frames().map((frame) => frame.url()) : [],
  }, null, 2));
}
if (failures) process.exitCode = 1;
