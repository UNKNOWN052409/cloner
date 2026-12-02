#!/usr/bin/env node
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildComponentCss, buildLayoutCss, generateProject } from "../src/reconstruction/generation/project-generator.js";
import { tokensCss } from "../src/reconstruction/analysis/layout-analyzer.js";
import { buildTokenFontFaces } from "../src/assets/fonts-manifest.js";
import { launchBrowser } from "../src/browser.js";

const requests = [];
const server = http.createServer((_req, res) => {
  requests.push(_req.url || "/");
  res.writeHead(204);
  res.end();
});
const results = [];
const check = (name, condition, detail = "") => {
  results.push(Boolean(condition));
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
let browser;
let fontFixture;
let fontOut;

try {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const hostileColor = `red; background-image:url("${origin}/hit?source=artifact-style")`;
  const hostileToken = `#fff; background-image:url("${origin}/hit?source=artifact-token")`;
  const hostileIndex = `7, body { background-image:url("${origin}/hit?source=artifact-index") } .cx-9`;
  const injectedLayout = buildLayoutCss([{ i: hostileIndex }], new Map([
    [hostileIndex, { confidence: 1, kind: "flex" }],
  ]));
  const css = buildComponentCss([
    {
      i: 7,
      tag: "div",
      parent: null,
      children: 0,
      text: "",
      rect: { x: 0, y: 0, w: 140, h: 70 },
      layout: { display: "block" },
      style: { backgroundColor: hostileColor },
    },
    {
      i: 8,
      tag: "div",
      parent: null,
      children: 0,
      text: "",
      rect: { x: 0, y: 0, w: 140, h: 70 },
      layout: { display: "block" },
      style: {
        backgroundColor: "rgb(12, 34, 56)",
        backgroundImage: "linear-gradient(90deg, rgb(12, 34, 56), rgb(78, 90, 12))",
        color: "rgb(240, 241, 242)",
        fontFamily: '"Inter; Display", sans-serif',
      },
    },
    {
      i: hostileIndex,
      tag: "div",
      parent: null,
      children: 0,
      text: "",
      rect: { x: 0, y: 0, w: 140, h: 70 },
      layout: { display: "block" },
      style: { backgroundColor: "white" },
    },
    {
      i: 9,
      tag: "div",
      parent: null,
      children: 0,
      text: "",
      rect: { x: 0, y: 0, w: 140, h: 70 },
      layout: { display: "block" },
      style: { backgroundImage: `url("${origin}/uncaptured.png")` },
    },
    {
      i: 10,
      tag: "div",
      parent: null,
      children: 0,
      text: "",
      rect: { x: 0, y: 0, w: 140, h: 70 },
      layout: { display: "block" },
      style: { backgroundImage: `u\\72l("${origin}/escaped.png")` },
    },
  ], new Map());
  const mappedBackgroundCss = buildComponentCss([{
    i: 11,
    tag: "div",
    parent: null,
    children: 0,
    text: "",
    rect: { x: 0, y: 0, w: 140, h: 70 },
    layout: { display: "block" },
    style: { backgroundImage: `url("${origin}/captured.png")` },
  }], new Map(), {
    assetMap: new Map([[`${origin}/captured.png`, "assets/images/captured.png"]]),
  });
  const tokenCss = tokensCss({
    colors: [[hostileToken, 4]],
    backgrounds: [],
    fontSizes: [["16px", 2]],
    radii: [["8px", 1]],
    fonts: [[`"Inter"; background-image:url("${origin}/hit?source=artifact-font")`, 3]],
    bodyBackground: hostileToken,
    bodyColor: `#111; background-image:url("${origin}/hit?source=artifact-body-color")`,
  });
  fontFixture = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-font-manifest-"));
  const fontOutsider = `${fontFixture}-outside`;
  fontOut = path.join(fontFixture, "generated");
  fs.mkdirSync(path.join(fontFixture, "assets", "fonts"), { recursive: true });
  fs.mkdirSync(path.join(fontFixture, "pages", "page-001"), { recursive: true });
  fs.mkdirSync(fontOut, { recursive: true });
  fs.mkdirSync(fontOutsider, { recursive: true });
  fs.writeFileSync(path.join(fontOutsider, "outside.woff2"), "synthetic font bytes");
  fs.writeFileSync(path.join(fontFixture, "assets", "fonts", "fonts-manifest.json"), JSON.stringify({
    fonts: [{
      family: `Injected"; } body { background-image: url("${origin}/hit?source=font-face"); } /*`,
      weight: "400",
      style: "normal",
      file: `../${path.basename(fontOutsider)}/outside.woff2`,
      format: "woff2",
    }, {
      family: "Safe Family",
      weight: "400",
      style: "normal",
      file: `../${path.basename(fontOutsider)}/outside.woff2`,
      format: "woff2",
    }],
  }));
  fs.writeFileSync(path.join(fontFixture, "pages", "page-001", "dom.json"), JSON.stringify({
    typography: [{ font: "Fixture Web Font", size: "16px", occurrences: 1 }],
  }));
  const fontResult = buildTokenFontFaces({
    jobDir: fontFixture,
    tokensCssText: "",
    outDir: fontOut,
  });
  const fontManifestCopiedOutside = fs.existsSync(path.join(fontOut, "public", "assets", "outside.woff2"));
  fs.mkdirSync(path.join(fontFixture, "assets", "images"), { recursive: true });
  fs.writeFileSync(path.join(fontFixture, "assets", "images", "captured.png"), "captured asset bytes");
  const projectResult = generateProject({
    outDir: fontOut,
    pageHtmls: [],
    tokensCssText: tokenCss,
    layoutCss: "",
    componentsCss: css,
    assetMap: new Map([
      ["https://fixture.invalid/captured.png", "assets/images/captured.png"],
      ["https://fixture.invalid/outside.png", `../${path.basename(fontOutsider)}/outside.woff2`],
    ]),
    assetRoot: fontFixture,
  });

  browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setContent(`<style>${css}\n${mappedBackgroundCss}\n${injectedLayout}\n${tokenCss}\n${fontResult.css}</style><div class="cx-7"></div><div class="cx-8"></div><div class="cx-9"></div><div class="cx-10"></div><div class="cx-11"></div>`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(600);

  check(
    "artifact style values cannot inject an additional CSS resource declaration",
    !css.includes(origin) && !injectedLayout.includes(origin),
    `${css}\n${injectedLayout}`,
  );
  check(
    "ordinary computed color, gradient, and quoted font-family values remain in generated CSS",
    css.includes("background:rgb(12, 34, 56)") &&
      css.includes("background-image:linear-gradient(90deg, rgb(12, 34, 56), rgb(78, 90, 12))") &&
      css.includes('font-family:"Inter; Display", sans-serif'),
    css,
  );
  check(
    "artifact design tokens cannot break out of custom properties or the body rule",
    !tokenCss.includes(origin) &&
      tokenCss.includes("--font-primary: system-ui, sans-serif;") &&
      tokenCss.includes("body { margin: 0; background: #fff; color: var(--color-1, #111);"),
    tokenCss,
  );
  check(
    "font manifest data cannot inject CSS through comments or @font-face descriptors",
    !fontResult.css.includes(origin) &&
      !fontResult.css.includes("Injected") &&
      fontResult.manifest.fontFaces.length === 0 &&
      !fontManifestCopiedOutside,
    fontResult.css,
  );
  check(
    "project asset copy independently rejects outside-root sources and retains a captured file",
    projectResult.copied === 1 &&
      projectResult.failed === 1 &&
      fs.existsSync(path.join(fontOut, "public", "assets", "captured.png")) &&
      !fs.existsSync(path.join(fontOut, "public", "assets", "outside.woff2")),
    JSON.stringify(projectResult),
  );
  check(
    "uncaptured and CSS-escaped background URLs are removed while captured assets map locally",
    css.includes(".cx-9 { display:block; background-image:none;") &&
      !css.includes("escaped.png") &&
      mappedBackgroundCss.includes('background-image:url("../public/assets/captured.png")') &&
      !mappedBackgroundCss.includes(origin),
    `${css}\n${mappedBackgroundCss}`,
  );
  check(
    "generated clone makes no request from the hostile style field",
    requests.length === 0,
    requests.join(", "),
  );
  await page.close();
} catch (error) {
  check("generated CSS artifact fixture completes", false, String(error?.stack || error));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  if (fontFixture) {
    const tempRoot = path.resolve(os.tmpdir());
    const candidates = [path.resolve(fontFixture), path.resolve(`${fontFixture}-outside`)];
    for (const candidate of candidates) {
      if (path.dirname(candidate) !== tempRoot || !path.basename(candidate).startsWith("cloner-font-manifest-")) {
        throw new Error("refusing to remove font-fixture data outside its dedicated temporary paths");
      }
    }
    fs.rmSync(path.resolve(fontFixture), { recursive: true, force: true });
    fs.rmSync(path.resolve(`${fontFixture}-outside`), { recursive: true, force: true });
  }
}

const passed = results.filter(Boolean).length;
console.log(`\nRESULT: ${passed}/${results.length} generated-CSS checks passed`);
if (!results.every(Boolean)) process.exitCode = 1;
