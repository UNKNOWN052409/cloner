#!/usr/bin/env node
import http from "node:http";

process.env.CLONER_ALLOW_PRIVATE_TARGETS = "1";
const { capturePage, launchBrowser } = await import("../src/browser.js");

const payloadRequests = [];
const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (url.pathname === "/") {
    const origin = `http://127.0.0.1:${server.address().port}`;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head>
      <meta http-equiv="refresh" content="600;url=${origin}/refresh?payload=shadow-refresh">
      <title>Shadow capture fixture</title>
    </head><body>
      <div id="shadow-host"></div>
      <script>
        const root = document.querySelector("#shadow-host").attachShadow({ mode: "open" });
        root.innerHTML = '<div once="captured-once"></div>' +
          '<script>fetch("${origin}/hit?payload=shadow-script")<\\/script>' +
          '<img src="${origin}/missing.png" onerror="fetch(\\'${origin}/hit?payload=shadow-handler\\')">' +
          '<iframe src="${origin}/frame?payload=shadow-iframe"></iframe>' +
          '<object data="${origin}/object?payload=shadow-object"></object>' +
          '<embed src="${origin}/embed?payload=shadow-embed">';
      </script>
    </body></html>`);
    return;
  }
  if (url.pathname === "/hit") payloadRequests.push(url.searchParams.get("payload"));
  if (["/frame", "/object", "/embed", "/refresh"].includes(url.pathname)) {
    payloadRequests.push(url.searchParams.get("payload"));
  }
  res.writeHead(url.pathname === "/missing.png" ? 404 : 204);
  res.end();
});

const results = [];
const check = (name, condition, detail = "") => {
  results.push(Boolean(condition));
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
let browser;

try {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await launchBrowser();
  const sourcePage = await browser.newPage();
  const captured = await capturePage(sourcePage, origin, { networkIdleMs: 600, spaWaitMs: 100 });

  check("capture includes the open shadow root as a declarative template", /shadowrootmode="open"/i.test(captured.html || ""));
  check(
    "scripts, refresh redirects, handlers, frames, and embedded objects are absent from serialized HTML",
    !/<script\b|<meta\b(?=[^>]*http-equiv=["']?refresh\b)|onerror\s*=|<(?:iframe|frame|object|embed)\b/i.test(captured.html || ""),
    (captured.html || "").match(/<script\b|<meta\b(?=[^>]*http-equiv=["']?refresh\b)|onerror\s*=|<(?:iframe|frame|object|embed)\b/i)?.[0] || "",
  );
  check(
    "sanitization preserves unrelated custom attributes beginning with `on`",
    /once="captured-once"/i.test(captured.html || ""),
  );

  payloadRequests.length = 0;
  const clonePage = await browser.newPage();
  const cloneHtml = (captured.html || "").replace(/content="600;url=/i, 'content="0;url=');
  await clonePage.setContent(cloneHtml, { waitUntil: "domcontentloaded" });
  await clonePage.waitForTimeout(700);
  check(
    "loading captured shadow DOM performs no attacker-controlled requests",
    payloadRequests.length === 0,
    payloadRequests.join(", "),
  );
  await clonePage.close();
  await sourcePage.close();
} catch (error) {
  check("shadow DOM capture fixture completes", false, String(error?.stack || error));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server.listening) await new Promise((resolve) => server.close(resolve));
}

const passed = results.filter(Boolean).length;
console.log(`\nRESULT: ${passed}/${results.length} shadow-DOM capture checks passed`);
if (!results.every(Boolean)) process.exitCode = 1;
