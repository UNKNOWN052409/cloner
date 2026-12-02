#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { chromium } from "playwright";
import { attachRequestGuard } from "../src/security/request-guard.js";
import { captureAssets } from "../src/pipeline/asset-capture.js";
import { createGuardedAssetFetch } from "../src/pipeline/asset-request.js";

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-asset-capture-ssrf-"));
const savedPrivateTargets = process.env.CLONER_ALLOW_PRIVATE_TARGETS;
const checks = [];

function check(name, passed, detail = "") {
  checks.push({ name, passed: Boolean(passed), detail });
  console.log(`${passed ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

function makeStore(root) {
  return {
    dirs: { root },
    writeJson(relativePath, value) {
      const target = path.join(root, relativePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(value));
    },
  };
}

const pathsHit = [];
const requestMeta = [];
const imageBody = Buffer.from("synthetic-image-body");
const fontBody = Buffer.from("synthetic-font-body");
const MAX_TEST_BYTES = 8 * 1024 * 1024;
const oversizeLengthBody = Buffer.alloc(MAX_TEST_BYTES + 1, 0x5a);
const oversizeInflatedBody = gzipSync(Buffer.alloc(MAX_TEST_BYTES + 1, 0x5a));
const budgetBody = Buffer.alloc(700, 0x44);
let oversizeLengthBytesSent = 0;
let chunkedBytesSent = 0;
let budgetBytesSent = 0;
const server = http.createServer((req, res) => {
  pathsHit.push(req.url);
  requestMeta.push({
    path: req.url,
    host: req.headers.host,
    cookie: req.headers.cookie || "",
    userAgent: req.headers["user-agent"] || "",
    referer: req.headers.referer || "",
  });
  if (req.url === "/oversize-length.png") {
    res.writeHead(200, {
      "content-type": "image/png",
      "content-length": String(oversizeLengthBody.length),
    });
    res.flushHeaders();
    const timer = setTimeout(() => {
      if (res.destroyed) return;
      oversizeLengthBytesSent += oversizeLengthBody.length;
      res.end(oversizeLengthBody);
    }, 100);
    res.on("close", () => clearTimeout(timer));
    return;
  }
  if (req.url === "/oversize-chunked.png") {
    res.writeHead(200, { "content-type": "image/png", "transfer-encoding": "chunked" });
    const chunk = Buffer.alloc(64 * 1024, 0x5a);
    const total = 16 * 1024 * 1024;
    const pump = () => {
      if (res.destroyed) return;
      const size = Math.min(chunk.length, total - chunkedBytesSent);
      chunkedBytesSent += size;
      const canContinue = res.write(chunk.subarray(0, size));
      if (chunkedBytesSent >= total) {
        res.end();
      } else if (canContinue) {
        setImmediate(pump);
      } else {
        res.once("drain", pump);
      }
    };
    pump();
    return;
  }
  if (req.url === "/oversize-inflated.png") {
    res.writeHead(200, {
      "content-type": "image/png",
      "content-encoding": "gzip",
      "content-length": String(oversizeInflatedBody.length),
    });
    res.end(oversizeInflatedBody);
    return;
  }
  if (req.url === "/budget-a.png" || req.url === "/budget-b.png") {
    res.writeHead(200, {
      "content-type": "image/png",
      "content-length": String(budgetBody.length),
    });
    res.flushHeaders();
    const timer = setTimeout(() => {
      if (res.destroyed) return;
      budgetBytesSent += budgetBody.length;
      res.end(budgetBody);
    }, 50);
    res.on("close", () => clearTimeout(timer));
    return;
  }
  if (req.url === "/pinned.png") {
    res.writeHead(200, {
      "content-type": "image/png",
      "content-length": String(imageBody.length),
    });
    res.end(imageBody);
    return;
  }
  if (req.url === "/legacy-public-redirect.png") {
    res.writeHead(302, {
      location: `http://127.0.0.1:${server.address().port}/legacy-blocked.png`,
    });
    res.end();
    return;
  }
  if (req.url === "/legacy-allowed-redirect.png") {
    res.writeHead(302, {
      location: `http://127.0.0.1:${server.address().port}/legacy-allowed-final.png`,
    });
    res.end();
    return;
  }
  if (req.url === "/legacy-allowed-final.png") {
    res.writeHead(200, {
      "content-type": "image/png",
      "content-length": String(imageBody.length),
    });
    res.end(imageBody);
    return;
  }
  if (req.url === "/set-cookie.png") {
    res.writeHead(200, {
      "content-type": "image/png",
      "content-length": String(imageBody.length),
      "set-cookie": "asset_followup=synthetic-value; Path=/; SameSite=Lax",
    });
    res.end(imageBody);
    return;
  }
  if (req.url === "/site.css") {
    const fontUrl = `http://127.0.0.1:${server.address().port}/probe.woff2`;
    const css = `@font-face{font-family:"Probe Sans";font-weight:400;src:url("${fontUrl}") format("woff2")}`;
    res.writeHead(200, { "content-type": "text/css", "content-length": String(Buffer.byteLength(css)) });
    res.end(css);
    return;
  }
  if (req.url === "/probe.woff2") {
    res.writeHead(200, { "content-type": "font/woff2", "content-length": String(fontBody.length) });
    res.end(fontBody);
    return;
  }
  res.writeHead(200, {
    "content-type": "image/png",
    "content-length": String(imageBody.length),
  });
  res.end(imageBody);
});

let browser;
let context;

try {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const loopbackUrl = `http://127.0.0.1:${server.address().port}/pixel.png`;
  delete process.env.CLONER_ALLOW_PRIVATE_TARGETS;

  browser = await chromium.launch({ headless: true });
  context = await browser.newContext();
  await attachRequestGuard(context, { logBlocked: false });

  const denied = await captureAssets(
    context,
    [{ phase: "response", status: 200, url: loopbackUrl, contentType: "image/png" }],
    makeStore(path.join(TEMP_ROOT, "denied")),
    { info() {}, warn() {} },
  );
  check(
    "production policy blocks a private asset URL before any network request",
    pathsHit.length === 0 && denied.count === 0,
    `requests=${pathsHit.length}, captured=${denied.count}`,
  );

  pathsHit.length = 0;
  process.env.CLONER_ALLOW_PRIVATE_TARGETS = "1";
  const optedIn = await captureAssets(
    context,
    [{ phase: "response", status: 200, url: loopbackUrl, contentType: "image/png" }],
    makeStore(path.join(TEMP_ROOT, "opted-in")),
    { info() {}, warn() {} },
  );
  check(
    "explicit private-target opt-in preserves local fixture asset capture",
    pathsHit.length === 1 && optedIn.count === 1 && optedIn.entries[0]?.localPath,
    `requests=${pathsHit.length}, captured=${optedIn.count}`,
  );

  const pinnedUrl = `http://pinned.invalid:${server.address().port}/pinned.png`;
  await context.addCookies([{ name: "asset_session", value: "synthetic-cookie", url: "http://pinned.invalid/" }]);
  const pinnedAsset = await captureAssets(
    context,
    [{ phase: "response", status: 200, url: pinnedUrl, contentType: "image/png" }],
    makeStore(path.join(TEMP_ROOT, "pinned-host")),
    { info() {}, warn() {} },
    {
      validateUrl: async (rawUrl) => rawUrl === pinnedUrl
        ? { ok: true, url: pinnedUrl, resolved: ["127.0.0.1"] }
        : { ok: false, error: "unexpected URL" },
    },
  );
  check(
    "asset transport connects only to the validator-pinned address",
    pinnedAsset.count === 1 && requestMeta.some((entry) =>
      entry.path === "/pinned.png" && entry.host === `pinned.invalid:${server.address().port}`),
    `requests=${requestMeta.filter((entry) => entry.path === "/pinned.png").length}, captured=${pinnedAsset.count}`,
  );
  check(
    "asset transport preserves cookies from the browser context",
    requestMeta.some((entry) =>
      entry.path === "/pinned.png" && entry.cookie.includes("asset_session=synthetic-cookie")),
  );
  check(
    "asset transport preserves the browser user agent",
    requestMeta.some((entry) => entry.path === "/pinned.png" && entry.userAgent.includes("Mozilla/")),
  );

  pathsHit.length = 0;
  const legacyRedirectUrl = `http://127.0.0.1:${server.address().port}/legacy-public-redirect.png`;
  const legacyRedirectFetch = createGuardedAssetFetch(context, {
    validateUrl: async (rawUrl) => rawUrl === legacyRedirectUrl
      ? { ok: true, url: legacyRedirectUrl, resolved: ["127.0.0.1"] }
      : { ok: false, error: "redirect destination rejected" },
  });
  let legacyRedirectRejected = false;
  try {
    await legacyRedirectFetch(legacyRedirectUrl, {}, 5000);
  } catch (error) {
    legacyRedirectRejected = error?.code === "ASSET_URL_REJECTED";
  }
  check(
    "legacy asset fetch validates a redirect before contacting its destination",
    legacyRedirectRejected &&
      pathsHit.filter((entry) => entry === "/legacy-public-redirect.png").length === 1 &&
      !pathsHit.includes("/legacy-blocked.png"),
    `requests=${pathsHit.join(",")}`,
  );

  pathsHit.length = 0;
  const allowedLegacyRedirectUrl = `http://127.0.0.1:${server.address().port}/legacy-allowed-redirect.png`;
  const allowedLegacyFinalUrl = `http://127.0.0.1:${server.address().port}/legacy-allowed-final.png`;
  await context.addCookies([{
    name: "legacy_session",
    value: "synthetic-legacy-cookie",
    url: `http://127.0.0.1:${server.address().port}/`,
  }]);
  const allowedLegacyFetch = createGuardedAssetFetch(context, {
    validateUrl: async (rawUrl) => [allowedLegacyRedirectUrl, allowedLegacyFinalUrl].includes(rawUrl)
      ? { ok: true, url: rawUrl, resolved: ["127.0.0.1"] }
      : { ok: false, error: "unexpected redirect destination" },
  });
  const allowedLegacyResponse = await allowedLegacyFetch(allowedLegacyRedirectUrl, {
    referer: "https://source.example.test/",
    "user-agent": "Cloner Fixture Agent",
  }, 5000);
  const allowedLegacyBody = Buffer.from(await allowedLegacyResponse.arrayBuffer());
  check(
    "legacy asset fetch preserves validated redirects, headers, and response bytes",
    allowedLegacyResponse.ok &&
      allowedLegacyResponse.status === 200 &&
      allowedLegacyBody.equals(imageBody) &&
      pathsHit.join(",") === "/legacy-allowed-redirect.png,/legacy-allowed-final.png" &&
      requestMeta.some((entry) =>
        entry.path === "/legacy-allowed-final.png" &&
        entry.cookie.includes("legacy_session=synthetic-legacy-cookie") &&
        entry.userAgent === "Cloner Fixture Agent" &&
        entry.referer === "https://source.example.test/"),
    `requests=${pathsHit.join(",")}, bytes=${allowedLegacyBody.length}`,
  );

  pathsHit.length = 0;
  chunkedBytesSent = 0;
  const oversizedLegacyUrl = `http://127.0.0.1:${server.address().port}/oversize-chunked.png`;
  const boundedLegacyFetch = createGuardedAssetFetch(context, {
    maxBytes: 1024,
    validateUrl: async (rawUrl) => rawUrl === oversizedLegacyUrl
      ? { ok: true, url: oversizedLegacyUrl, resolved: ["127.0.0.1"] }
      : { ok: false, error: "unexpected URL" },
  });
  let legacyOversizeRejected = false;
  try {
    await boundedLegacyFetch(oversizedLegacyUrl, {}, 5000);
  } catch (error) {
    legacyOversizeRejected = error?.code === "ASSET_TOO_LARGE";
  }
  check(
    "legacy asset fetch enforces the body cap while streaming",
    legacyOversizeRejected &&
      pathsHit.length === 1 &&
      chunkedBytesSent < 16 * 1024 * 1024,
    `requests=${pathsHit.length}, streamed=${chunkedBytesSent}`,
  );

  pathsHit.length = 0;
  budgetBytesSent = 0;
  const legacyBudgetUrls = [
    `http://127.0.0.1:${server.address().port}/budget-a.png`,
    `http://127.0.0.1:${server.address().port}/budget-b.png`,
  ];
  const legacyBudgetFetch = createGuardedAssetFetch(context, {
    maxBytes: 800,
    maxTotalBytes: 1024,
    validateUrl: async (rawUrl) => legacyBudgetUrls.includes(rawUrl)
      ? { ok: true, url: rawUrl, resolved: ["127.0.0.1"] }
      : { ok: false, error: "unexpected URL" },
  });
  const firstBudgetResponse = await legacyBudgetFetch(legacyBudgetUrls[0], {}, 5000);
  const firstBudgetBody = Buffer.from(await firstBudgetResponse.arrayBuffer());
  let aggregateBudgetRejected = false;
  try {
    await legacyBudgetFetch(legacyBudgetUrls[1], {}, 5000);
  } catch (error) {
    aggregateBudgetRejected = error?.code === "ASSET_TOO_LARGE";
  }
  check(
    "legacy asset fetch shares a site-wide streamed byte budget",
    firstBudgetResponse.ok &&
      firstBudgetBody.length === budgetBody.length &&
      aggregateBudgetRejected &&
      pathsHit.includes("/budget-a.png") &&
      pathsHit.includes("/budget-b.png") &&
      budgetBytesSent === budgetBody.length,
    `requests=${pathsHit.join(",")}, sent=${budgetBytesSent}, accepted=${firstBudgetBody.length}`,
  );

  requestMeta.length = 0;
  const setCookieUrl = loopbackUrl.replace("/pixel.png", "/set-cookie.png");
  const cookieFollowupUrl = loopbackUrl.replace("/pixel.png", "/cookie-check.png");
  await captureAssets(
    context,
    [
      { phase: "response", status: 200, url: setCookieUrl, contentType: "image/png" },
      { phase: "response", status: 200, url: cookieFollowupUrl, contentType: "image/png" },
    ],
    makeStore(path.join(TEMP_ROOT, "set-cookie")),
    { info() {}, warn() {} },
  );
  check(
    "asset response cookies are merged into the browser context",
    requestMeta.some((entry) =>
      entry.path === "/cookie-check.png" && entry.cookie.includes("asset_followup=synthetic-value")),
  );

  const lengthLimited = await captureAssets(
    context,
    [{ phase: "response", status: 200, url: loopbackUrl.replace("/pixel.png", "/oversize-length.png"), contentType: "image/png" }],
    makeStore(path.join(TEMP_ROOT, "oversize-length")),
    { info() {}, warn() {} },
  );
  check(
    "oversize Content-Length is rejected before reading the body",
    lengthLimited.count === 0 && oversizeLengthBytesSent === 0,
    `captured=${lengthLimited.count}, sent=${oversizeLengthBytesSent}`,
  );

  const chunkedLimited = await captureAssets(
    context,
    [{ phase: "response", status: 200, url: loopbackUrl.replace("/pixel.png", "/oversize-chunked.png"), contentType: "image/png" }],
    makeStore(path.join(TEMP_ROOT, "oversize-chunked")),
    { info() {}, warn() {} },
  );
  check(
    "chunked response is aborted at the streaming byte limit",
    chunkedLimited.count === 0 && chunkedBytesSent < 16 * 1024 * 1024,
    `captured=${chunkedLimited.count}, streamed=${chunkedBytesSent}`,
  );

  const inflatedLimited = await captureAssets(
    context,
    [{ phase: "response", status: 200, url: loopbackUrl.replace("/pixel.png", "/oversize-inflated.png"), contentType: "image/png" }],
    makeStore(path.join(TEMP_ROOT, "oversize-inflated")),
    { info() {}, warn() {} },
  );
  check(
    "compressed response is rejected when decoded bytes exceed the limit",
    inflatedLimited.count === 0 && oversizeInflatedBody.length < MAX_TEST_BYTES,
    `captured=${inflatedLimited.count}, compressed=${oversizeInflatedBody.length}, expanded=${MAX_TEST_BYTES + 1}`,
  );

  pathsHit.length = 0;
  const siteCssUrl = `http://127.0.0.1:${server.address().port}/site.css`;
  const fontUrl = `http://127.0.0.1:${server.address().port}/probe.woff2`;
  const allowedCssAssets = await captureAssets(
    context,
    [{ phase: "response", status: 200, url: siteCssUrl, contentType: "text/css" }],
    makeStore(path.join(TEMP_ROOT, "allowed-css-font")),
    { info() {}, warn() {} },
  );
  check(
    "explicit opt-in preserves CSS and discovered font capture",
    pathsHit.includes("/site.css") &&
      pathsHit.includes("/probe.woff2") &&
      allowedCssAssets.count === 2 &&
      allowedCssAssets.fonts?.fonts?.some((font) => font.url === fontUrl),
    `requests=${pathsHit.join(",")}, captured=${allowedCssAssets.count}`,
  );

  pathsHit.length = 0;
  const cssAssets = await captureAssets(
    context,
    [{ phase: "response", status: 200, url: siteCssUrl, contentType: "text/css" }],
    makeStore(path.join(TEMP_ROOT, "css-font")),
    { info() {}, warn() {} },
    {
      validateUrl: async (rawUrl) => rawUrl === siteCssUrl
        ? { ok: true, url: siteCssUrl, resolved: ["127.0.0.1"] }
        : { ok: false, error: "font destination rejected" },
    },
  );
  check(
    "CSS-discovered font URLs use the same host policy",
    pathsHit.includes("/site.css") && !pathsHit.includes("/probe.woff2") && cssAssets.count === 1,
    `requests=${pathsHit.join(",")}, captured=${cssAssets.count}`,
  );

  const publicUrl = "https://assets.example.test/image.png";
  const privateRedirect = loopbackUrl.replace("/pixel.png", "/metadata");
  const validationCalls = [];
  const requestCalls = [];
  const redirectContext = {
    async newPage() {
      return { async close() {} };
    },
  };
  const redirectResult = await captureAssets(
    redirectContext,
    [{ phase: "response", status: 200, url: publicUrl, contentType: "image/png" }],
    makeStore(path.join(TEMP_ROOT, "redirect")),
    { info() {}, warn() {} },
    {
      validateUrl: async (rawUrl) => {
        validationCalls.push(rawUrl);
        return rawUrl === publicUrl
          ? { ok: true, url: publicUrl, resolved: ["203.0.113.10"] }
          : { ok: false, error: "private destination" };
      },
      requestAsset: async (_context, url, options) => {
        requestCalls.push({ url, options });
        return { status: 302, headers: { location: privateRedirect }, body: null, ok: false };
      },
    },
  );
  check(
    "redirect targets pass through the same URL policy",
    validationCalls.includes(publicUrl) && validationCalls.includes(privateRedirect),
    `validated=${validationCalls.length}`,
  );
  check(
    "asset transport uses the validated address set for each request",
    requestCalls.length === 1 &&
      requestCalls[0].options?.resolved?.join(",") === "203.0.113.10" &&
      requestCalls[0].url === publicUrl,
    `requests=${requestCalls.length}, pinned=${requestCalls[0]?.options?.resolved?.length}`,
  );
  check(
    "a rejected redirect response is not persisted as an asset",
    redirectResult.count === 0,
    `captured=${redirectResult.count}`,
  );

  const finalPublicUrl = "https://cdn.example.test/final.png";
  const allowedValidationCalls = [];
  const allowedRequestCalls = [];
  const allowedRedirectContext = {
    async newPage() {
      return { async close() {} };
    },
  };
  const allowedRedirect = await captureAssets(
    allowedRedirectContext,
    [{ phase: "response", status: 200, url: publicUrl, contentType: "image/png" }],
    makeStore(path.join(TEMP_ROOT, "allowed-redirect")),
    { info() {}, warn() {} },
    {
      validateUrl: async (rawUrl) => {
        allowedValidationCalls.push(rawUrl);
        return [publicUrl, finalPublicUrl].includes(rawUrl)
          ? { ok: true, url: rawUrl, resolved: ["203.0.113.10"] }
          : { ok: false, error: "destination rejected" };
      },
      requestAsset: async (_context, url, options) => {
        allowedRequestCalls.push({ url, options });
        if (url === publicUrl) {
          return { status: 302, headers: { location: finalPublicUrl }, body: null, ok: false };
        }
        return { status: 200, headers: { "content-type": "image/png" }, body: imageBody, ok: true };
      },
    },
  );
  check(
    "validated public redirects still capture the final asset",
    allowedValidationCalls.includes(publicUrl) &&
      allowedValidationCalls.includes(finalPublicUrl) &&
      allowedRequestCalls.map((call) => call.url).join(",") === `${publicUrl},${finalPublicUrl}` &&
      allowedRequestCalls.every((call) => call.options?.resolved?.join(",") === "203.0.113.10") &&
      allowedRedirect.count === 1,
    `validated=${allowedValidationCalls.length}, requests=${allowedRequestCalls.length}, captured=${allowedRedirect.count}`,
  );
  check(
    "every hop in an allowed redirect chain is separately resolved and pinned",
    allowedRequestCalls.length === 2 && allowedValidationCalls.length === 2,
    `validated=${allowedValidationCalls.length}, requests=${allowedRequestCalls.length}`,
  );

  const budgetUrls = [
    "https://assets.example.test/first.png",
    "https://assets.example.test/second.png",
  ];
  const budgetBodies = [Buffer.alloc(20, 0x31), Buffer.alloc(20, 0x32)];
  const budgetCalls = [];
  const budgetResult = await captureAssets(
    redirectContext,
    budgetUrls.map((url) => ({ phase: "response", status: 200, url, contentType: "image/png" })),
    makeStore(path.join(TEMP_ROOT, "total-byte-budget")),
    { info() {}, warn() {} },
    {
      maxTotalBytes: 25,
      validateUrl: async (url) => ({ ok: budgetUrls.includes(url), url, resolved: ["203.0.113.10"] }),
      requestAsset: async (_context, url, options) => {
        const body = budgetBodies[budgetUrls.indexOf(url)];
        budgetCalls.push({ url, maxBytes: options.maxBytes });
        return {
          status: 200,
          headers: { "content-type": "image/png" },
          ok: true,
          body: options.maxBytes >= body.length ? body : null,
          tooLarge: options.maxBytes < body.length,
        };
      },
    },
  );
  check(
    "stored assets share a bounded total byte budget",
    budgetResult.count === 1 &&
      budgetResult.bytes === budgetBodies[0].length &&
      budgetCalls.map((call) => call.maxBytes).join(",") === "25,5",
    `captured=${budgetResult.count}, bytes=${budgetResult.bytes}, requestLimits=${budgetCalls.map((call) => call.maxBytes).join(",")}`,
  );
} catch (error) {
  check("asset-capture SSRF test setup completed", false, error?.message || String(error));
} finally {
  if (savedPrivateTargets === undefined) delete process.env.CLONER_ALLOW_PRIVATE_TARGETS;
  else process.env.CLONER_ALLOW_PRIVATE_TARGETS = savedPrivateTargets;
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
  if (server.listening) await new Promise((resolve) => server.close(resolve));

  const resolvedRoot = path.resolve(TEMP_ROOT);
  const resolvedBase = path.resolve(os.tmpdir());
  if (
    path.dirname(resolvedRoot) === resolvedBase &&
    path.basename(resolvedRoot).startsWith("cloner-asset-capture-ssrf-")
  ) {
    fs.rmSync(resolvedRoot, { recursive: true, force: true });
  } else {
    throw new Error("refusing to remove unexpected asset-capture test directory");
  }
}

const failed = checks.filter((result) => !result.passed);
console.log(`\nRESULT: ${failed.length ? `FAIL (${failed.length}/${checks.length} failed)` : `PASS (${checks.length} checks passed)`}`);
if (failed.length) process.exitCode = 1;
