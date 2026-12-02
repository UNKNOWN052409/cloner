#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { chromium } from "playwright";
import { rewriteHtml, finalizeCssRewrite } from "../src/assets.js";

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-legacy-resource-egress-"));
const requests = [];
const imageBody = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/mWQAAAAASUVORK5CYII=",
  "base64",
);
const cssFile = path.join(TEMP_ROOT, "assets", "css", "site.css");
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url || "/", "http://localhost").pathname;
  requests.push(pathname);
  if (pathname === "/clone/index.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(cloneHtml);
    return;
  }
  if (pathname === "/clone/assets/css/site.css") {
    res.writeHead(200, { "content-type": "text/css; charset=utf-8" });
    res.end(fs.readFileSync(cssFile));
    return;
  }
  if (pathname.startsWith("/clone/assets/")) {
    res.writeHead(200, { "content-type": "image/png", "content-length": String(imageBody.length) });
    res.end(imageBody);
    return;
  }
  if (pathname.startsWith("/missing/") || pathname.startsWith("/captured/")) {
    const contentType = pathname.endsWith(".css")
      ? "text/css"
      : pathname.endsWith(".html")
        ? "text/html"
        : "image/png";
    res.writeHead(200, { "content-type": contentType });
    res.end(pathname.endsWith(".css")
      ? "body { color: red; }"
      : pathname.endsWith(".html")
        ? "<!doctype html><title>embedded resource</title>"
        : imageBody);
    return;
  }
  res.writeHead(404);
  res.end();
});

let browser;
let cloneHtml = "";
const checks = [];
function check(name, passed, detail = "") {
  checks.push({ name, passed: Boolean(passed), detail });
  console.log(`${passed ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

try {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const pageUrl = `${origin}/source/index.html`;
  const urlMap = new Map([
    [`${origin}/captured/image.png`, "assets/images/captured-image.png"],
    [`${origin}/captured/srcset.png`, "assets/images/captured-srcset.png"],
    [`${origin}/captured/inline.png`, "assets/images/captured-inline.png"],
    [`${origin}/captured/css.png`, "assets/images/captured-css.png"],
    [`${origin}/captured/image-set.png`, "assets/images/captured-image-set.png"],
    [`${origin}/captured/image-set-inline.png`, "assets/images/captured-image-set-inline.png"],
    [`${origin}/captured/table-background.png`, "assets/images/captured-table-background.png"],
    [`${origin}/captured/preload-image.png`, "assets/images/captured-preload-image.png"],
    [`${origin}/captured/site.css`, "assets/css/site.css"],
  ]);

  fs.mkdirSync(path.dirname(cssFile), { recursive: true });
  fs.writeFileSync(
    cssFile,
    `@import url("${origin}/missing/import.css");
     @im\\70ort url("${origin}/missing/escaped-import.css");
     .missing { background-image: url("${origin}/missing/css.png"); }
     .captured { background-image: url("${origin}/captured/css.png"); }
     .escaped { background-image: u\\72l("${origin}/missing/escaped-css.png"); }
     .image-set { background-image: image-set("${origin}/missing/image-set.png" 2x, "${origin}/captured/image-set.png" 1x); }
     .escaped-image-set { background-image: image\\2d set("${origin}/missing/escaped-image-set.png" 1x); }`,
  );
  const cssFiles = [{ file: "assets/css/site.css", cssUrl: `${origin}/captured/site.css` }];
  await finalizeCssRewrite(cssFiles, TEMP_ROOT, urlMap);

  const sourceHtml = `<!doctype html><html><head>
    <base href="${origin}/source/">
    <meta http-equiv="refr&#x65;sh" content="1;url=${origin}/missing/meta-refresh.png">
    <link rel="stylesheet" href="${origin}/missing/site.css">
    <link rel="style&#x73;heet" href="${origin}/missing/entity-site.css">
    <link rel="stylesheet" href="${origin}/captured/site.css">
    <link rel="preload" as="image" imagesrcset="${origin}/missing/preload-image.png 1x">
    <link rel="preload" as="image" imagesrcset="${origin}/missing/preload-image.png 2x, ${origin}/captured/preload-image.png 1x">
  </head><body background="${origin}/missing/body-background.png">
    <table background="${origin}/captured/table-background.png"><tbody><tr><td>captured background fixture</td></tr></tbody></table>
    <iframe name="submit-sink" hidden></iframe>
    <iframe id="srcdoc-frame" srcdoc="<img src='${origin}/missing/srcdoc.png'><script>fetch('${origin}/missing/srcdoc-script.png').catch(()=>{})</script>"></iframe>
    <form id="external-form" action="${origin}/missing/form-submit" method="post" target="submit-sink">
      <input name="value" value="fixture"><button type="submit">submit</button>
    </form>
    <form id="formaction-form" action="local-submit" method="get" target="submit-sink">
      <button type="submit" formaction="${origin}/missing/formaction-submit">override</button>
    </form>
    <form id="entity-form" action="https&#58;//127.0.0.1:${server.address().port}/missing/entity-form-submit" method="post" target="submit-sink">
      <button type="submit">entity action</button>
    </form>
    <a id="ping-link" href="${origin}/clone/index.html#ping" ping="${origin}/missing/link-ping">local link with beacon</a>
    <a id="entity-href" href="https&#58;//127.0.0.1:${server.address().port}/missing/entity-href">entity href</a>
    <img id="missing-image" src="${origin}/missing/image.png">
    <img id="entity-src" src="https&#58;//127.0.0.1:${server.address().port}/missing/entity-src.png">
    <img id="captured-image" src="${origin}/captured/image.png">
    <img id="responsive-image" srcset="${origin}/missing/srcset.png 1x, ${origin}/captured/srcset.png 2x">
    <img id="entity-srcset" srcset="https&#58;//127.0.0.1:${server.address().port}/missing/entity-srcset.png 1x">
    <video id="missing-poster" poster="${origin}/missing/poster.png"></video>
    <object id="missing-object" data="${origin}/missing/object.html" type="text/html" width="200" height="100"></object>
    <embed id="missing-embed" src="${origin}/missing/embed.pdf" type="application/pdf">
    <div id="missing-inline" class="missing" style="width:20px;height:20px;background-image:url('${origin}/missing/inline.png')"></div>
    <div id="captured-inline" class="captured" style="width:20px;height:20px;background-image:url('${origin}/captured/inline.png')"></div>
    <div id="missing-css" class="missing" style="width:20px;height:20px"></div>
    <div id="captured-css" class="captured" style="width:20px;height:20px"></div>
    <div id="image-set-css" class="image-set" style="width:20px;height:20px"></div>
    <div id="image-set-inline" style="width:20px;height:20px;background-image:image-set('${origin}/missing/inline-image-set.png' 2x, '${origin}/captured/image-set-inline.png' 1x)"></div>
    <div id="dynamic-image-set" style="width:20px;height:20px;--remote-image:'${origin}/missing/var-image-set.png';background-image:image-set(var(--remote-image) 1x)"></div>
    <div id="entity-inline-style" style="width:20px;height:20px;background-image:u&#x72;l('${origin}/missing/entity-inline.png')"></div>
    <svg width="24" height="24"><rect width="24" height="24" fill="u&#x72;l(${origin}/missing/entity-svg.svg#paint)"></rect></svg>
    <div id="escaped-inline" style="background-image:u\\72l('${origin}/missing/escaped-inline.png')"></div>
    <div id="escaped-image-set-inline" style="width:20px;height:20px;background-image:image\\2d set('${origin}/missing/escaped-image-set-inline.png' 1x)"></div>
    <style>.escaped-style { background-image: u\\72l("${origin}/missing/escaped-style.png"); }</style>
  </body></html>`;
  cloneHtml = rewriteHtml(sourceHtml, pageUrl, urlMap, origin);

  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
  await page.goto(`${origin}/clone/index.html`, { waitUntil: "networkidle" });

  const localAssetHits = requests.filter((url) => url.startsWith("/clone/assets/"));
  const capturedBackground = await page.locator("#captured-inline").evaluate((element) =>
    getComputedStyle(element).backgroundImage);
  const imageSetBackground = await page.locator("#image-set-css").evaluate((element) =>
    getComputedStyle(element).backgroundImage);
  await page.waitForTimeout(1300);
  await page.locator("#external-form").evaluate((form) => form.requestSubmit());
  await page.locator("#formaction-form").evaluate((form) =>
    form.requestSubmit(form.querySelector('button[type="submit"]')));
  await page.locator("#entity-form").evaluate((form) => form.requestSubmit());
  await page.locator("#ping-link").evaluate((link) => link.click());
  await page.locator("#entity-href").evaluate((link) => link.click());
  await page.waitForTimeout(100);
  const sourceResourceHits = requests.filter((url) =>
    url.startsWith("/missing/") ||
    url.startsWith("/captured/") ||
    url.startsWith("/source/assets/"));
  check(
    "unmapped HTML, legacy backgrounds, object, srcset, poster, and meta-refresh resources make no source requests",
    sourceResourceHits.length === 0,
    `sourceRequests=${sourceResourceHits.join(",")}`,
  );
  check(
    "unmapped stylesheet, @import, and CSS url() references make no source requests",
    sourceResourceHits.length === 0,
    `sourceRequests=${sourceResourceHits.join(",")}`,
  );
  check(
    "captured local image, stylesheet, and CSS assets still load",
    localAssetHits.includes("/clone/assets/images/captured-image.png") &&
      localAssetHits.includes("/clone/assets/images/captured-inline.png") &&
      localAssetHits.includes("/clone/assets/css/site.css") &&
      localAssetHits.includes("/clone/assets/images/captured-css.png") &&
      localAssetHits.includes("/clone/assets/images/captured-image-set.png") &&
      localAssetHits.includes("/clone/assets/images/captured-image-set-inline.png") &&
      localAssetHits.includes("/clone/assets/images/captured-preload-image.png") &&
      localAssetHits.includes("/clone/assets/images/captured-table-background.png"),
    `localRequests=${localAssetHits.join(",")}, inline=${capturedBackground}, imageSet=${imageSetBackground}, stylesheet=${fs.readFileSync(cssFile, "utf8")}`,
  );
  check(
    "unmapped resource attributes are absent from the reconstructed HTML",
    !/\s(?:src|srcset|poster|href)="[^"]*\/missing\//i.test(cloneHtml) &&
      !cloneHtml.includes("image-set(var(--remote-image)") &&
      !/<base\b[^>]*\shref\s*=/i.test(cloneHtml) &&
      !/<meta\b(?=[^>]*http-equiv=["']?refresh\b)/i.test(cloneHtml) &&
      !cloneHtml.includes("entity-site.css") &&
      !cloneHtml.includes("entity-form-submit") &&
      !cloneHtml.includes("/missing/entity-href") &&
      !cloneHtml.includes("entity-src.png") &&
      !cloneHtml.includes("entity-srcset.png") &&
      !cloneHtml.includes(`${origin}/missing/preload-image.png`) &&
      cloneHtml.includes('imagesrcset="assets/images/captured-preload-image.png 1x"') &&
      !/<object\b[^>]*\sdata\s*=/i.test(cloneHtml) &&
      !/<iframe\b[^>]*\ssrcdoc\s*=/i.test(cloneHtml) &&
      !cloneHtml.includes("entity-inline.png") &&
      !cloneHtml.includes("entity-svg.svg") &&
      !/<body\b[^>]*\sbackground\s*=\s*["']?[^"'>]*\/missing\//i.test(cloneHtml) &&
      cloneHtml.includes('background="assets/images/captured-table-background.png"') &&
      !/<form\b[^>]*\saction\s*=\s*["']?https?:/i.test(cloneHtml) &&
      !/<(?:button|input)\b[^>]*\sformaction\s*=\s*["']?https?:/i.test(cloneHtml) &&
      !/<a\b[^>]*\sping\s*=/i.test(cloneHtml) &&
      cloneHtml.includes('action="local-submit"') &&
      cloneHtml.includes('src="assets/images/captured-image.png"') &&
      cloneHtml.includes('href="assets/css/site.css"'),
  );
  check(
    "CSS-escaped URL functions cannot bypass the resource filter",
    !requests.some((url) => url.startsWith("/missing/escaped-")) &&
      !fs.readFileSync(cssFile, "utf8").includes("/missing/escaped-css.png") &&
      !fs.readFileSync(cssFile, "utf8").includes("/missing/escaped-import.css") &&
      !cloneHtml.includes("/missing/escaped-inline.png") &&
      !requests.some((url) => url.startsWith("/missing/escaped-image-set")) &&
      !cloneHtml.includes("/missing/escaped-image-set-inline.png") &&
      !fs.readFileSync(cssFile, "utf8").includes("/missing/escaped-image-set.png"),
  );

  await page.close();
} catch (error) {
  check("legacy resource-egress fixture completed", false, error?.message || String(error));
} finally {
  await browser?.close().catch(() => {});
  if (server.listening) await new Promise((resolve) => server.close(resolve));

  const resolvedRoot = path.resolve(TEMP_ROOT);
  const resolvedBase = path.resolve(os.tmpdir());
  if (
    path.dirname(resolvedRoot) === resolvedBase &&
    path.basename(resolvedRoot).startsWith("cloner-legacy-resource-egress-")
  ) {
    fs.rmSync(resolvedRoot, { recursive: true, force: true });
  } else {
    throw new Error("refusing to remove unexpected legacy resource-egress test directory");
  }
}

const failed = checks.filter((result) => !result.passed);
console.log(`\nRESULT: ${failed.length ? `FAIL (${failed.length}/${checks.length} failed)` : `PASS (${checks.length} checks passed)`}`);
if (failed.length) process.exitCode = 1;
