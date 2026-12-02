import assert from "node:assert/strict";
import http from "node:http";
import { chromium } from "playwright";
import { buildRuntime } from "../src/runtimeTemplate.js";

const server = http.createServer((request, response) => {
  if (request.url === "/") {
    response.writeHead(200, { "content-type": "text/html" });
    response.end('<!doctype html><button data-cloner-trigger="open-menu">Open menu</button><button data-cloner-trigger="open-module">Open module</button>');
    return;
  }
  if (request.url === "/public/assets/captured.html") {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<script>parent.__capturedFrameXss = 1</script>");
    return;
  }
  if (request.url === "/public/assets/captured.png" || request.url === "/public/assets/captured-background.png") {
    response.writeHead(200, { "content-type": "image/png" });
    response.end(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZ1sAAAAASUVORK5CYII=", "base64"));
    return;
  }
  response.writeHead(404);
  response.end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const attackerRequests = [];
  const formRequests = [];
  const capturedFrameRequests = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/public/assets/captured.html") capturedFrameRequests.push(request.url());
  });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === "attacker.invalid") {
      attackerRequests.push(url.href);
      await route.abort();
      return;
    }
    await route.continue();
  });
  page.on("request", (request) => {
    if (new URL(request.url()).searchParams.has("replay")) formRequests.push(request.url());
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const html = `<img src="data:image/png;base64,AAAA" onerror="window.__replayXss=1">
    <svg onload="window.__svgXss=1"></svg>
    <script>window.__inlineScript=1</script>
    <iframe srcdoc="&lt;script&gt;parent.__frameXss=1&lt;/script&gt;"></iframe>
    <frameset><frame src="public/assets/captured.html"></frameset>
    <a href="javascript:window.__hrefXss=1">Unsafe action</a>
    <form id="captured-form"><input type="hidden" name="replay" value="submitted"><button id="submit-captured-form" type="submit">Submit captured form</button></form>
    <img src="https://attacker.invalid/pixel.png">
    <img id="captured-local" src="public/assets/captured.png">
    <div id="captured-local-background" style="background-image:url(public/assets/captured-background.png)">Captured panel</div>
    <div style="background-image:url(https://attacker.invalid/background.png)">Remote background</div>`;
  const escapedCss = `<div style="background-image:u\\72l(https://attacker.invalid/escaped-background.png)">Escaped remote background</div>`;
  const replayHtml = html + escapedCss;
  await page.addScriptTag({
    content: buildRuntime([
      {
        id: "open-menu",
        kind: "overlay",
        text: "Open menu",
        html: replayHtml,
        box: { x: "10;background-image:url(https://attacker.invalid/box.png);/*" },
      },
      {
        id: "open-module",
        kind: "module",
        text: "Open module",
        html: "<p>Captured module</p>",
        box: { w: "200px;background-image:url(https://attacker.invalid/module.png);/*" },
      },
    ]),
  });
  await page.getByRole("button", { name: "Open menu" }).click();
  await page.waitForTimeout(250);

  const state = await page.evaluate(() => {
    const panel = document.querySelector("[data-cloner-overlay]");
    return {
      replayed: !!panel,
      overlayLeft: panel?.style.left || null,
      eventHandlers: panel
        ? [...panel.querySelectorAll("*")].flatMap((el) =>
            [...el.attributes].filter((attribute) => /^on/i.test(attribute.name)).map((attribute) => attribute.name))
        : [],
      scriptCount: panel?.querySelectorAll("script").length || 0,
      frameCount: panel?.querySelectorAll("iframe,frame,frameset,object,embed,foreignObject").length || 0,
      unsafeHref: panel?.querySelector("a")?.getAttribute("href") || null,
      remoteResources: panel
        ? [...panel.querySelectorAll("[src],[poster],[srcset], [style]")].filter((el) =>
            /attacker\.invalid/i.test(
              [el.getAttribute("src"), el.getAttribute("poster"), el.getAttribute("srcset"), el.getAttribute("style")]
                .filter(Boolean).join(" "),
            )).length
        : 0,
      localImage: panel?.querySelector("#captured-local")?.getAttribute("src") || null,
      localBackground: panel?.querySelector("#captured-local-background")?.getAttribute("style") || null,
      xss: window.__replayXss || window.__svgXss || window.__inlineScript || window.__frameXss || window.__hrefXss || 0,
    };
  });

  assert.equal(state.replayed, true, "recorded overlay should open");
  assert.equal(state.overlayLeft, "0px", "invalid captured overlay coordinates fall back to a safe position");
  assert.equal(state.xss, 0, `captured markup executed code: ${JSON.stringify(state)}`);
  assert.deepEqual(state.eventHandlers, [], "replayed markup must not retain event-handler attributes");
  assert.equal(state.scriptCount, 0, "replayed markup must not contain scripts");
  assert.equal(state.frameCount, 0, "replayed markup must not contain nested active documents");
  assert.ok(!state.unsafeHref || state.unsafeHref === "#", "replayed markup must not preserve javascript URLs");
  assert.equal(state.remoteResources, 0, "replayed markup must not retain external resource references");
  assert.equal(state.localImage, "public/assets/captured.png", "captured project-local images remain available");
  assert.match(state.localBackground || "", /public\/assets\/captured-background\.png/, "captured project-local CSS images remain available");
  assert.deepEqual(attackerRequests, [], "replayed markup must not request attacker-controlled resources");
  assert.deepEqual(capturedFrameRequests, [], "replayed markup must not load local HTML into nested browsing contexts");
  await page.getByRole("button", { name: "Submit captured form" }).click();
  await page.waitForTimeout(100);
  assert.deepEqual(formRequests, [], "forms inside replayed panels must not submit to the clone page");
  assert.equal(new URL(page.url()).searchParams.has("replay"), false, "replay form submission must not navigate the clone");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Open module" }).click();
  await page.waitForTimeout(100);
  const moduleBox = await page.locator("[data-cloner-module]").evaluate((el) => ({
    left: el.style.left,
    top: el.style.top,
    width: el.style.width,
  }));
  assert.deepEqual(moduleBox, { left: "60px", top: "80px", width: "" }, "invalid captured module geometry falls back to safe values");
  assert.deepEqual(attackerRequests, [], "malformed captured panel geometry must not inject CSS resource URLs");
  console.log("PASS: replayed markup is inert, causes no external requests, and cannot submit forms");
} finally {
  await browser.close();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
