#!/usr/bin/env node
import assert from "node:assert/strict";
import http from "node:http";
import { launchBrowser, newContext } from "../src/browser.js";
import {
  createTargetScopeRouteHandler,
  normalizeTargetAuthorization,
} from "../src/security/target-authorization.js";

process.env.CLONER_ALLOW_PRIVATE_TARGETS = "1";

let browser = null;
let context = null;
let server = null;
const requests = [];
const blockedPaths = [];

function listen(serverToListen) {
  return new Promise((resolve, reject) => {
    serverToListen.once("error", reject);
    serverToListen.listen(0, "127.0.0.1", resolve);
  });
}

async function main() {
  server = http.createServer((request, response) => {
    const requestUrl = new URL(request.url || "/", "http://127.0.0.1");
    requests.push(requestUrl.pathname);
    if (requestUrl.pathname === "/sw.js") {
      response.writeHead(200, {
        "content-type": "application/javascript; charset=utf-8",
        "service-worker-allowed": "/",
        "cache-control": "no-store",
      });
      response.end(`
        self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));
        self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
        self.addEventListener("message", (event) => {
          if (event.data !== "navigate-out-of-scope") return;
          event.waitUntil((async () => {
            const [client] = await self.clients.matchAll({ type: "window" });
            if (client) await client.navigate("/catalog");
          })());
        });
      `);
      return;
    }
    if (requestUrl.pathname === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><title>Registering</title><script>
        (async () => {
          await navigator.serviceWorker.register("/sw.js");
          await navigator.serviceWorker.ready;
          if (!navigator.serviceWorker.controller) {
            location.reload();
            return;
          }
          document.title = "Controlled by service worker";
          console.log("fixture-service-worker-controlled");
          navigator.serviceWorker.controller.postMessage("navigate-out-of-scope");
        })().catch((error) => { document.title = "setup failed: " + error.message; });
      </script>`);
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><title>Catalog</title><h1>Out of scope</h1>`);
  });
  await listen(server);

  const targetUrl = `http://127.0.0.1:${server.address().port}/`;
  const authorization = normalizeTargetAuthorization(targetUrl, {
    authorized: true,
    scope: "single-page",
  });
  browser = await launchBrowser({ headless: true });
  context = await newContext(browser, {
    viewport: { width: 640, height: 480 },
    serviceWorkers: "allow",
  });
  await context.route("**/*", createTargetScopeRouteHandler(
    targetUrl,
    authorization,
    (pathname) => blockedPaths.push(pathname),
  ));
  const page = await context.newPage();
  const consoleMessages = [];
  page.on("console", (message) => consoleMessages.push(message.text()));
  await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 10000 });
  await page.waitForTimeout(1500);

  const evidence = {
    finalPath: new URL(page.url()).pathname,
    catalogRequests: requests.filter((pathname) => pathname === "/catalog").length,
    blockedPaths,
    serviceWorkerControlled: consoleMessages.includes("fixture-service-worker-controlled"),
  };
  console.log("Service-worker target-scope probe:", JSON.stringify(evidence));
  assert.equal(evidence.serviceWorkerControlled, true, "fixture never obtained a controlling service worker");
  assert.ok(blockedPaths.includes("/catalog"), "scope route never observed the service-worker navigation");
  assert.equal(evidence.catalogRequests, 0, "out-of-scope navigation reached the local source server");
  assert.equal(evidence.finalPath, "/", "page left the single-page authorization scope");
  console.log("PASS  service-worker navigation remains within the attested route scope");
}

try {
  await main();
} finally {
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
}
