// Playwright engine: cookies, launch fallback (bundled chromium → Edge → Chrome),
// per-page capture (DOM serialization, screenshots, asset sniffing, design tokens).
import fs from "node:fs";
import path from "node:path";
import { bus } from "./events.js";
import { readCredentialJson } from "./security/credential-file.js";
// SSRF hardening (hunt G5.3): every context gets a request-level guard so
// redirects, subresources, iframes and WebSockets re-run the private-host
// policy. A per-context pinned proxy also owns the final DNS resolution and
// connects to one of the exact addresses it validated.
import {
  attachRequestGuard,
  assertSafeNavigationUrl,
  guardPageWebSockets,
  markPinnedEgressContext,
} from "./security/request-guard.js";
import { startPinnedEgressProxy } from "./security/pinned-egress-proxy.js";

export function disableWebRtcPeerConnections() {
  for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection"]) {
    try {
      Object.defineProperty(globalThis, name, {
        configurable: false,
        enumerable: false,
        writable: false,
        value: undefined,
      });
    } catch {}
  }
}

export async function webRtcPeerConnectionsUnavailable(page) {
  return page.evaluate(() =>
    typeof globalThis.RTCPeerConnection === "undefined" &&
    typeof globalThis.webkitRTCPeerConnection === "undefined"
  ).catch(() => false);
}

let pwPromise = null;
async function pw() {
  if (!pwPromise) pwPromise = import("playwright");
  return pwPromise;
}

// ---- cookies -------------------------------------------------------------

export function loadCookies(file) {
  const value = readCredentialJson(file, { purpose: "task-cookies", allowPlaintext: true });
  if (typeof value === "string") return parseCookies(value);
  const cookies = Array.isArray(value) ? value : value?.cookies;
  if (!Array.isArray(cookies)) throw new Error("cookie file must contain a cookie array");
  return normalizeCookieArray(cookies);
}

export function parseCookies(input) {
  if (Array.isArray(input)) return normalizeCookieArray(input);
  const text = typeof input === "string" ? input.trim() : "";
  if (text.startsWith("[")) {
    // JSON export (EditThisCookie / devtools style)
    const arr = JSON.parse(text);
    if (!Array.isArray(arr)) throw new Error("cookie JSON must contain an array");
    return normalizeCookieArray(arr);
  }
  if (text.startsWith("{")) throw new Error("cookie JSON must contain an array");
  // Netscape format
  const out = [];
  for (const [index, originalLine] of text.split(/\r?\n/).entries()) {
    let line = originalLine;
    let httpOnly = false;
    if (line.startsWith("#HttpOnly_")) {
      line = line.slice("#HttpOnly_".length);
      httpOnly = true;
    } else if (!line.trim() || line.startsWith("#")) {
      continue;
    }
    const fields = line.split("\t");
    if (fields.length < 7) throw new Error(`cookie file line ${index + 1} is malformed`);
    const [domain, flag, p, secure, expires, name, ...rest] = fields;
    if (!domain.trim() || !name || !p.startsWith("/") ||
        !["TRUE", "FALSE"].includes(flag.toUpperCase()) ||
        !["TRUE", "FALSE"].includes(secure.toUpperCase()) ||
        !/^-?\d+$/.test(expires)) {
      throw new Error(`cookie file line ${index + 1} is malformed`);
    }
    const expiration = Number(expires);
    if (expiration < 0 && expiration !== -1) throw new Error(`cookie file line ${index + 1} is malformed`);
    out.push({
      name,
      value: rest.join("\t"),
      domain: flag.toUpperCase() === "TRUE" ? "." + domain.replace(/^\./, "") : domain,
      path: p,
      expires: expiration > 0 ? expiration : -1,
      secure: secure.toUpperCase() === "TRUE",
      httpOnly,
    });
  }
  return normalizeCookieArray(out);
}

export function validateCookieArray(arr, { allowDefaultPath = false } = {}) {
  if (!Array.isArray(arr)) throw new Error("cookie input must be an array");
  for (const [index, cookie] of arr.entries()) {
    const invalid = (field) => {
      throw new Error(`cookie ${index} has an invalid ${field}`);
    };
    if (!cookie || typeof cookie !== "object" || Array.isArray(cookie)) invalid("record");
    if (typeof cookie.name !== "string") invalid("name");
    if (typeof cookie.value !== "string") invalid("value");

    const hasUrl = cookie.url !== undefined && cookie.url !== null;
    const hasDomain = cookie.domain !== undefined && cookie.domain !== null;
    if (hasUrl) {
      if (typeof cookie.url !== "string" || !cookie.url.trim()) invalid("url");
      let parsed;
      try { parsed = new URL(cookie.url); } catch { invalid("url"); }
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) invalid("url");
      if (hasDomain || cookie.path !== undefined && cookie.path !== null) invalid("url scope");
    } else {
      if (!hasDomain || typeof cookie.domain !== "string" || !cookie.domain.trim()) invalid("domain");
      if (cookie.path === undefined || cookie.path === null) {
        if (!allowDefaultPath) invalid("path");
      } else if (typeof cookie.path !== "string" || !cookie.path.startsWith("/")) {
        invalid("path");
      }
    }

    for (const field of ["httpOnly", "secure"]) {
      if (cookie[field] !== undefined && typeof cookie[field] !== "boolean") invalid(field);
    }
    for (const field of ["expires", "expirationDate"]) {
      const value = cookie[field];
      if (value === undefined || value === null) continue;
      if (typeof value !== "number" || !Number.isFinite(value) ||
          (value < 0 && value !== -1) || value > 253402300799) invalid(field);
    }
    if (cookie.sameSite !== undefined && cookie.sameSite !== null) {
      const value = String(cookie.sameSite).toLowerCase();
      if (!["none", "no_restriction", "lax", "strict", "unspecified"].includes(value)) invalid("sameSite");
      if (["none", "no_restriction"].includes(value) && cookie.secure !== true) invalid("secure for SameSite=None");
    }
    if (cookie.partitionKey !== undefined && typeof cookie.partitionKey !== "string") invalid("partitionKey");
  }
  return arr;
}

function normalizeCookieArray(arr) {
  validateCookieArray(arr, { allowDefaultPath: true });
  return arr.map((c) => ({
    name: c.name,
    value: c.value,
    ...(c.url ? { url: c.url } : { domain: c.domain, path: c.path || "/" }),
    expires: typeof c.expirationDate === "number" ? Math.floor(c.expirationDate) : typeof c.expires === "number" ? c.expires : undefined,
    httpOnly: c.httpOnly ?? false,
    secure: c.secure ?? false,
    sameSite: normSameSite(c.sameSite),
    ...(c.partitionKey !== undefined ? { partitionKey: c.partitionKey } : {}),
  }));
}
function normSameSite(s) {
  const v = String(s || "").toLowerCase();
  if (v === "no_restriction" || v === "none") return "None";
  if (v === "lax") return "Lax";
  if (v === "strict") return "Strict";
  if (v === "unspecified") return undefined;
  return undefined;
}

// ---- launch --------------------------------------------------------------

export async function launchBrowser(opts = {}) {
  const { chromium } = await pw();
  const headless = opts.headless !== false;
  const attempts = [
    () => chromium.launch({ headless, ...opts.launch }),
    () => chromium.launch({ headless, channel: "msedge" }),
    () => chromium.launch({ headless, channel: "chrome" }),
  ];
  let lastErr;
  for (const a of attempts) {
    try {
      return await a();
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`no browser could launch (tried bundled chromium, msedge, chrome): ${lastErr?.message}`);
}

function isValidPinnedEgressProxy(proxy) {
  if (
    !proxy ||
    typeof proxy.url !== "string" ||
    typeof proxy.username !== "string" ||
    !proxy.username ||
    typeof proxy.password !== "string" ||
    !proxy.password ||
    typeof proxy.close !== "function"
  ) return false;

  try {
    const url = new URL(proxy.url);
    const port = Number(url.port);
    return url.protocol === "http:" &&
      url.hostname === "127.0.0.1" &&
      Number.isInteger(port) &&
      port >= 1 &&
      port <= 65535 &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash;
  } catch {
    return false;
  }
}

export async function newContext(browser, {
  cookies,
  viewport,
  storage,
  requestGuard = true,
  ignoreHTTPSErrors = true,
  serviceWorkers = "allow",
  requestGuardLookup,
  egressProxyFactory = startPinnedEgressProxy,
} = {}) {
  if (cookies != null) validateCookieArray(cookies);
  const egressProxy = requestGuard ? await egressProxyFactory() : null;
  if (requestGuard && !isValidPinnedEgressProxy(egressProxy)) {
    try { await egressProxy?.close?.(); } catch {}
    throw new Error("guarded browser context requires a loopback pinned egress proxy");
  }
  let ctx = null;
  try {
    const contextOptions = {
      viewport,
      ignoreHTTPSErrors,
      serviceWorkers,
      ...(egressProxy ? {
        proxy: {
          server: egressProxy.url,
          username: egressProxy.username,
          password: egressProxy.password,
        },
      } : {}),
    };
    ctx = await browser.newContext(contextOptions);
    if (requestGuard) {
      await attachRequestGuard(ctx, requestGuardLookup ? { lookup: requestGuardLookup } : undefined);
      if (egressProxy) markPinnedEgressContext(ctx);
      // Untrusted source pages can use TURN TCP and STUN UDP outside Chromium's
      // HTTP proxy. Capture contexts do not need live peer connections; hide
      // both constructors before any page script runs.
      await ctx.addInitScript(disableWebRtcPeerConnections);
    }
    if (egressProxy) {
      ctx.once("close", () => { void egressProxy.close().catch(() => {}); });
    }
    if (cookies?.length) await ctx.addCookies(cookies);
    // SPA auth often lives in localStorage/sessionStorage (cookies alone don't restore it)
    if (storage && (storage.ls || storage.ss)) {
      const lines = [];
      for (const [k, v] of Object.entries(storage.ls || {})) lines.push(`try{localStorage.setItem(${JSON.stringify(k)},${JSON.stringify(v)})}catch(e){}`);
      for (const [k, v] of Object.entries(storage.ss || {})) lines.push(`try{sessionStorage.setItem(${JSON.stringify(k)},${JSON.stringify(v)})}catch(e){}`);
      await ctx.addInitScript(lines.join("\n"));
    }
    // force WebGL contexts to preserve their drawing buffer so charts/ladders can be
    // snapshotted via toDataURL at capture time (must run before the page creates contexts)
    await ctx.addInitScript(() => {
      try {
        const orig = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
          if (/webgl/i.test(String(type))) {
            const opts = { ...(rest[0] || {}), preserveDrawingBuffer: true };
            return orig.call(this, type, opts, ...rest.slice(1));
          }
          return orig.call(this, type, ...rest);
        };
      } catch (e) {}
    });
    return ctx;
  } catch (error) {
    if (ctx) await ctx.close().catch(() => {});
    if (egressProxy) await egressProxy.close().catch(() => {});
    throw error;
  }
}

// ---- capture -------------------------------------------------------------

const MEDIA_HINT = /\.(png|jpe?g|webp|gif|svg|ico|avif|woff2?|ttf|otf|mp4|webm|m4a|mp3|js|mjs|json)(\?|$)/i;

export function attachSniffer(ctx, sink) {
  ctx.on("response", (res) => {
    try {
      const url = res.url();
      if (!/^https?:/i.test(url)) return;
      const type = res.headers()["content-type"] || "";
      const interesting =
        /image|font|video\/|audio\//i.test(type) ||
        /text\/css|javascript|ecmascript/i.test(type) ||
        // JSON: language/i18n packs, config and API data — the whole app data layer
        (/json/i.test(type) && !/event-stream/i.test(type)) ||
        MEDIA_HINT.test(url);
      if (interesting && !/\/favicon\.ico$/i.test(url)) sink.add(url);
    } catch {}
  });
}

// SPA modules mount progressively — wait until the DOM stops growing. For canvas
// apps (charts/terminals) require the canvases to actually be there: a "stable but
// empty" workspace would produce a degraded clone. expectCanvas: canvases were seen
// earlier in this session and MUST come back (used after the post-recording reload).
// Every probe below is hard-bounded (race against a timer) — an SPA with constant
// websocket/price-stream traffic can no longer stretch this phase into minutes.
const probeDeadline = (p, ms, fallback) =>
  Promise.race([p, new Promise((r) => setTimeout(() => r(fallback), ms))]);

async function waitForAppSettle(page, spaWaitMs = 15000, { expectCanvas = false } = {}) {
  const deadline = Date.now() + Math.max(5000, spaWaitMs);
  let prev = -1, stable = 0, maxCanvas = 0;
  let prevCounts = "", countsStable = 0;
  while (Date.now() < deadline && stable < 3 && countsStable < 3) {
    await page.waitForTimeout(1200);
    const len = await probeDeadline(
      page.evaluate(() => document.body.innerHTML.length).catch(() => prev), 5000, prev,
    );
    const canvasCount = await probeDeadline(
      page.evaluate(() => document.querySelectorAll("canvas").length).catch(() => 0), 5000, 0,
    );
    maxCanvas = Math.max(maxCanvas, canvasCount);
    const canvasReady = maxCanvas === 0 || canvasCount > 0;
    // task 3.4.x fix: marketing/SPA pages mount sections PROGRESSIVELY (scroll /
    // animation-triggered), so innerHTML length can look stable while button/tab/
    // header counts still grow — each capture then froze a different mount stage
    // (Tradovate: one /welcome URL → 12 "distinct" states + carousel drift). Wait
    // for the SAME count family the state fingerprint uses to go stable too.
    const counts = await probeDeadline(
      page.evaluate(() => {
        const q = (s) => document.querySelectorAll(s).length;
        return JSON.stringify([q("button"), q("a"), q("input"), q("table"), q("canvas"), q("[role='dialog'],dialog"), q("[role='tab']"), q("header,[role='banner']")]);
      }).catch(() => prevCounts), 5000, prevCounts,
    );
    stable = len === prev && canvasReady ? stable + 1 : 0;
    countsStable = counts === prevCounts ? countsStable + 1 : 0;
    prev = len;
    prevCounts = counts;
  }
  if (maxCanvas > 0 || expectCanvas) {
    await page
      .waitForFunction(() => document.querySelectorAll("canvas").length > 0, undefined, { timeout: 10000 })
      .catch(() => bus.emit("log", { level: "warn", msg: "canvas modules did not remount — clone may be degraded" }));
    await page.waitForTimeout(600); // let the chart engine finish painting
  }
}

// auto-dismiss native JS dialogs (alert/confirm/beforeunload) — one unanswered
// dialog freezes every page.evaluate and used to hang runs for hours.
function guardDialogs(page) {
  page.on("dialog", (d) => d.dismiss().catch(() => {}));
}

export async function capturePage(page, url, { networkIdleMs = 6000, spaWaitMs = 15000, interactions = null } = {}) {
  bus.emit("page:goto", { url });
  guardDialogs(page);
  await guardPageWebSockets(page, { logBlocked: false });
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
  // post-navigation assertion: where did we ACTUALLY land? A redirect chain
  // into a private/loopback target must fail the task, never produce a clone.
  const landedCheck = assertSafeNavigationUrl(page.url());
  if (!landedCheck.ok) {
    await page.close().catch(() => {});
    throw new Error(`ssrf-guard: ${landedCheck.error}`);
  }
  let idle = true;
  try {
    await page.waitForLoadState("networkidle", { timeout: networkIdleMs });
  } catch {
    idle = false;
  }
  // trigger lazy loading, then return to top
  await autoScroll(page);
  await waitForAppSettle(page, spaWaitMs);
  // task 3.4.x fix: lazy hero/carousel art loads as CSS background-image — the old
  // settle check never awaited those, so the capture froze the blue fallback color
  // into screenshot + styles (Tradovate flat-blue clone bug). Await the art first,
  // then FREEZE carousels/animations so every capture sees the same slide-0 state.
  await waitForPageArtLoaded(page, 9000);
  await freezeDynamicUi(page);
  if (!idle) bus.emit("log", { level: "info", msg: "long-loading app — captured after DOM stabilized" });
  await page.waitForTimeout(400);

  const title = await page.title().catch(() => "");
  const finalUrl = page.url();

  const tokens = await probeDeadline(page.evaluate(designTokens), 6000, {}).catch(() => ({}));
  const stack = await probeDeadline(page.evaluate(detectStack), 6000, null).catch(() => null);
  const tokensV2 = await probeDeadline(page.evaluate(designTokensV2), 8000, null).catch(() => null);

  // PRISTINE-FIRST capture, UPGRADED (user directive: old-Pywl behavior — scroll +
  // click every button FIRST, then capture): mark safe triggers, expand each with
  // an Escape reset so the page is at its FULLY-MOUNTED stage when the clone
  // freezes it. Overlays are reset after every click; nothing is recorded yet.
  let preMarked = [];
  if (interactions) {
    try {
      const { markTriggers } = await import("./interactions.js");
      preMarked = (await markTriggers(page, { max: 100 })).marked || [];
    } catch (e) {
      bus.emit("log", { level: "warn", msg: `markTriggers failed: ${e.message.slice(0, 90)}` });
    }
  }
  const expandedCount = await expandViaTriggers(page, preMarked, {});
  if (expandedCount) bus.emit("log", { level: "info", msg: `pre-capture expansion: ${expandedCount} trigger(s) clicked + reset` });
  await waitForAppSettle(page, Math.min(spaWaitMs, 10000), {});
  await waitForPageArtLoaded(page, 6000);
  await freezeDynamicUi(page);
  const screenshot = await page.screenshot({ fullPage: true, timeout: 20000 }).catch(() => null);

  const html = await probeDeadline(page.evaluate(serializeEnhanced), 25000, null);
  if (!html) {
    // serialize never came back (frozen page) — one bounded retry on a fresh load,
    // WITHOUT interactions, so we never ship a dead/empty shell
    bus.emit("log", { level: "warn", msg: "serialize timed out — retrying capture without interactions…" });
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
    const retryCheck = assertSafeNavigationUrl(page.url());
    if (!retryCheck.ok) throw new Error(`ssrf-guard: ${retryCheck.error}`);
    await waitForAppSettle(page, Math.min(spaWaitMs, 12000));
    preMarked = [];
    if (interactions) {
      try {
        const { markTriggers } = await import("./interactions.js");
        preMarked = (await markTriggers(page, { max: 100 })).marked || [];
      } catch {}
    }
  }
  // let (not const): the interaction prune below rewrites dead trigger attrs
  let htmlFinal = html;
  // boot-shell guard: a real app page is never this small
  if (htmlFinal && htmlFinal.length < 8000) {
    bus.emit("log", { level: "warn", msg: `serialized DOM suspiciously small (${htmlFinal.length}B) — SPA may not have mounted; clone will be a boot shell` });
  }

  // NOW explore: clicks may mutate the workspace freely — the clone is already frozen
  let recordedInteractions = [];
  if (interactions) {
    try {
      const { recordInteractions } = await import("./interactions.js");
      recordedInteractions = await recordInteractions(page, {
        ...(interactions === true ? {} : interactions),
        preMarked,
      });
      // prune dead trigger attrs from the FROZEN html — attrs whose id produced no
      // record would be decorative buttons in the clone (spec: none allowed)
      if (htmlFinal && recordedInteractions.length) {
        const wired = new Set(recordedInteractions.map((r) => r.id));
        htmlFinal = htmlFinal.replace(/ data-cloner-trigger="(t\d+)"/g, (m, id) => (wired.has(id) ? m : ""));
      }
    } catch (e) {
      bus.emit("log", { level: "warn", msg: `interaction recording failed: ${e.message.slice(0, 90)}` });
    }
  }

  // sniffed video/audio URLs currently on the page (bounded probe)
  const passwordForm = await probeDeadline(
    page.evaluate(() => document.querySelectorAll('input[type="password"]').length > 0).catch(() => false),
    5000,
    false,
  );
  const media = await probeDeadline(
    page
      .evaluate(() =>
        [...document.querySelectorAll("video[src], video > source[src], audio[src], audio > source[src]")]
          .map((v) => new URL(v.src, location.href).href)
          .filter((u) => /^https?:/i.test(u)),
      )
      .catch(() => []),
    5000,
    [],
  );

  // Best-effort Chromium MHTML reference snapshot via the DevTools Protocol:
  // rendered page/resources Chromium serializes at this capture point; it is
  // not a guarantee of pixel-identical rendering in another environment.
  const mhtml = await captureMhtmlSnapshot(page);

  return { title, finalUrl, screenshot, tokens, stack, tokensV2, html: htmlFinal, media, passwordForm, interactions: recordedInteractions, mhtml };
}

// Page.captureSnapshot("mhtml") serializes Chromium's rendered page and
// available resources into a reference artifact beside the editable HTML.
export async function captureMhtmlSnapshot(page) {
  let cdp = null;
  try {
    cdp = await page.context().newCDPSession(page);
    const snap = await Promise.race([
      cdp.send("Page.captureSnapshot", { format: "mhtml" }),
      new Promise((_, rej) => setTimeout(() => rej(new Error("captureSnapshot deadline 25s")), 25000)),
    ]);
    const data = snap?.data || null;
    if (data) bus.emit("log", { level: "info", msg: `full-frontend snapshot captured (mhtml ${(data.length / 1024 / 1024).toFixed(1)}MB)` });
    return data;
  } catch (e) {
    bus.emit("log", { level: "warn", msg: `mhtml snapshot failed: ${String(e?.message || e).slice(0, 70)}` });
    return null;
  } finally {
    if (cdp) await cdp.detach().catch(() => {});
  }
}

export async function autoScroll(page, {
  maxDistance = 20000,
  stepDelayMs = 120,
  maxSteps = 120,
  bottomSettleMs = 120,
  maxDurationMs = 8000,
  timeoutMs = 45000,
  maxNestedDistance = 8000,
  maxNestedContainers = 12,
  maxNodesToInspect = 20000,
} = {}) {
  const distanceLimit = Number.isSafeInteger(maxDistance) && maxDistance > 0
    ? Math.min(maxDistance, 60000)
    : 20000;
  const delay = Number.isSafeInteger(stepDelayMs) && stepDelayMs >= 0
    ? Math.min(stepDelayMs, 1000)
    : 120;
  const stepLimit = Number.isSafeInteger(maxSteps) && maxSteps > 0
    ? Math.min(maxSteps, 300)
    : 120;
  const bottomSettle = Number.isSafeInteger(bottomSettleMs) && bottomSettleMs >= 0
    ? Math.min(bottomSettleMs, 5000)
    : 120;
  const durationLimit = Number.isSafeInteger(maxDurationMs) && maxDurationMs > 0
    ? Math.min(maxDurationMs, 30000)
    : 8000;
  const nestedDistanceLimit = Number.isSafeInteger(maxNestedDistance) && maxNestedDistance > 0
    ? Math.min(maxNestedDistance, 30000)
    : 8000;
  const nestedContainerLimit = Number.isSafeInteger(maxNestedContainers) && maxNestedContainers > 0
    ? Math.min(maxNestedContainers, 50)
    : 12;
  const nodeScanLimit = Number.isSafeInteger(maxNodesToInspect) && maxNodesToInspect > 0
    ? Math.min(maxNodesToInspect, 50000)
    : 20000;
  const deadline = Number.isSafeInteger(timeoutMs) && timeoutMs > 0
    ? Math.min(timeoutMs, 45000, durationLimit + 2000)
    : durationLimit + 2000;
  return probeDeadline(
    page.evaluate(async ({
      distanceLimit,
      delay,
      stepLimit,
      bottomSettle,
      durationLimit,
      nestedDistanceLimit,
      nestedContainerLimit,
      nodeScanLimit,
    }) => {
      const root = document.documentElement;
      const startX = window.scrollX || 0;
      const startY = window.scrollY || 0;
      const startedAt = Date.now();
      const captureStyleProperty = (style, property) => ({
        value: style.getPropertyValue(property),
        priority: style.getPropertyPriority(property),
      });
      const restoreStyleProperty = (style, property, original) => {
        if (original.value) style.setProperty(property, original.value, original.priority);
        else style.removeProperty(property);
      };
      const originalBehavior = captureStyleProperty(root.style, "scroll-behavior");
      root.style.setProperty("scroll-behavior", "auto", "important");
      let steps = 0;
      let iterations = 0;
      let distance = 0;
      let reachedBottom = false;
      let nestedDistance = 0;
      let nestedSteps = 0;
      let horizontalDistance = 0;
      let horizontalSteps = 0;
      let containerDistance = 0;
      let containerVisited = 0;
      let nestedVisited = 0;
      let horizontalVisited = 0;
      let nestedScanCapped = false;
      let scannedNodes = 0;
      let nestedScanComplete = false;
      let nextNestedIndex = 0;
      const nestedRecords = new Map();
      try {
        const pause = async (maximumMs = delay) => {
          const remainingMs = durationLimit - (Date.now() - startedAt);
          if (maximumMs > 0 && remainingMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, Math.min(maximumMs, remainingMs)));
          }
        };
        while (
          steps < stepLimit &&
          iterations < stepLimit &&
          distance < distanceLimit &&
          Date.now() - startedAt < durationLimit
        ) {
          iterations++;
          const currentY = window.scrollY || 0;
          const documentHeight = Math.max(
            document.body?.scrollHeight || 0,
            root.scrollHeight || 0,
          );
          const bottomY = Math.max(0, documentHeight - window.innerHeight);
          if (currentY >= bottomY) {
            const remainingMs = durationLimit - (Date.now() - startedAt);
            if (bottomSettle > 0 && remainingMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, Math.min(bottomSettle, remainingMs)));
            }
            const settledHeight = Math.max(
              document.body?.scrollHeight || 0,
              root.scrollHeight || 0,
            );
            if (settledHeight <= documentHeight) {
              reachedBottom = true;
              break;
            }
            continue;
          }
          const step = Math.max(400, Math.floor(window.innerHeight * 0.8));
          const nextY = Math.min(currentY + step, startY + distanceLimit, bottomY);
          if (nextY <= currentY) {
            reachedBottom = currentY >= bottomY;
            break;
          }
          window.scrollTo(startX, nextY);
          steps++;
          if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
          distance = Math.max(0, Math.min(distanceLimit, (window.scrollY || 0) - startY));
        }
        const finalHeight = Math.max(
          document.body?.scrollHeight || 0,
          root.scrollHeight || 0,
        );
        reachedBottom = reachedBottom ||
          (window.scrollY || 0) + window.innerHeight >= finalHeight - 1;

        const documentWidth = Math.max(
          document.body?.scrollWidth || 0,
          root.scrollWidth || 0,
        );
        const documentHorizontalRange = Math.max(0, documentWidth - (root.clientWidth || window.innerWidth));
        const documentHorizontalDetected = documentHorizontalRange > 1;
        let documentHorizontalDistance = 0;
        let documentHorizontalSteps = 0;
        let documentHorizontalResult = null;

        if (documentHorizontalDetected) {
          const rtl = getComputedStyle(root).direction === "rtl";
          documentHorizontalResult = {
            distance: 0,
            steps: 0,
            reachedEnd: false,
            capped: false,
          };
          // Traverse from the logical start edge so lazy content on either
          // side is exposed even when the caller began at a scrolled offset.
          if (Math.abs(Number(window.scrollX) || 0) > 1) {
            window.scrollTo(0, window.scrollY || 0);
            await pause();
          }
          while (
            steps < stepLimit &&
            Date.now() - startedAt < durationLimit &&
            documentHorizontalDistance < distanceLimit
          ) {
            const width = Math.max(document.body?.scrollWidth || 0, root.scrollWidth || 0);
            const range = Math.max(0, width - (root.clientWidth || window.innerWidth));
            const endX = rtl ? -range : range;
            const currentX = Number(window.scrollX) || 0;
            const reachedEnd = rtl ? currentX <= endX + 1 : currentX >= endX - 1;
            if (reachedEnd) {
              await pause(Math.min(bottomSettle, Math.max(delay, 120)));
              const settledWidth = Math.max(document.body?.scrollWidth || 0, root.scrollWidth || 0);
              const settledRange = Math.max(0, settledWidth - (root.clientWidth || window.innerWidth));
              const settledEndX = rtl ? -settledRange : settledRange;
              const settledAtEnd = rtl
                ? (Number(window.scrollX) || 0) <= settledEndX + 1
                : (Number(window.scrollX) || 0) >= settledEndX - 1;
              if (settledAtEnd) {
                documentHorizontalResult.reachedEnd = true;
                break;
              }
              continue;
            }

            const perStep = Math.max(400, Math.floor((root.clientWidth || window.innerWidth) * 0.8));
            const remainingDistance = distanceLimit - documentHorizontalDistance;
            const nextX = rtl
              ? Math.max(endX, currentX - perStep, currentX - remainingDistance)
              : Math.min(endX, currentX + perStep, currentX + remainingDistance);
            if (Math.abs(nextX - currentX) <= 1) break;
            window.scrollTo(nextX, window.scrollY || 0);
            await pause();
            const moved = Math.abs((Number(window.scrollX) || 0) - currentX);
            if (moved <= 0) break;
            steps++;
            documentHorizontalSteps++;
            documentHorizontalDistance += moved;
            documentHorizontalResult.distance += moved;
            documentHorizontalResult.steps++;
          }
          const finalWidth = Math.max(document.body?.scrollWidth || 0, root.scrollWidth || 0);
          const finalRange = Math.max(0, finalWidth - (root.clientWidth || window.innerWidth));
          const finalEndX = rtl ? -finalRange : finalRange;
          documentHorizontalResult.reachedEnd = documentHorizontalResult.reachedEnd || (
            rtl
              ? (Number(window.scrollX) || 0) <= finalEndX + 1
              : (Number(window.scrollX) || 0) >= finalEndX - 1
          );
          documentHorizontalResult.capped = !documentHorizontalResult.reachedEnd;
        }

        const nestedWalker = document.createTreeWalker(document.body || root, 1);
        const discoverNested = () => {
          const found = [];
          while (scannedNodes < nodeScanLimit) {
            if (Date.now() - startedAt >= durationLimit) {
              nestedScanCapped = true;
              break;
            }
            const element = nestedWalker.nextNode();
            if (!element) {
              nestedScanComplete = true;
              break;
            }
            scannedNodes++;
            if (
              nestedRecords.has(element)
            ) continue;
            const style = getComputedStyle(element);
            const vertical = /^(auto|scroll|overlay)$/.test(style.overflowY) &&
              element.clientHeight >= 2 && element.scrollHeight > element.clientHeight + 1;
            const horizontal = /^(auto|scroll|overlay)$/.test(style.overflowX) &&
              element.clientWidth >= 2 && element.scrollWidth > element.clientWidth + 1;
            if (!vertical && !horizontal) continue;
            const rect = element.getBoundingClientRect();
            if (rect.width < 2 || rect.height < 2 || style.display === "none" || style.visibility === "hidden") continue;
            const record = {
              element,
              index: nextNestedIndex++,
              vertical,
              horizontal,
              originalScrollTop: element.scrollTop,
              originalScrollLeft: element.scrollLeft,
              originalScrollBehavior: captureStyleProperty(element.style, "scroll-behavior"),
              originalScrollSnapType: captureStyleProperty(element.style, "scroll-snap-type"),
              verticalResult: null,
              horizontalResult: null,
            };
            nestedRecords.set(element, record);
            found.push(record);
          }
          if (!nestedScanComplete && !nestedScanCapped && scannedNodes >= nodeScanLimit) {
            if (nestedWalker.nextNode()) nestedScanCapped = true;
            else nestedScanComplete = true;
          }
          return found;
        };

        const scrollVertical = async (element, index) => {
          const result = { index, distance: 0, steps: 0, reachedBottom: false, capped: false };
          element.scrollTop = 0;
          await pause();
          while (
            steps < stepLimit &&
            Date.now() - startedAt < durationLimit &&
            containerDistance < nestedDistanceLimit
          ) {
            const currentTop = Math.max(0, element.scrollTop || 0);
            const bottomTop = Math.max(0, (element.scrollHeight || 0) - element.clientHeight);
            if (currentTop >= bottomTop - 1) {
              await pause(bottomSettle);
              const settledBottomTop = Math.max(0, (element.scrollHeight || 0) - element.clientHeight);
              if (settledBottomTop <= (element.scrollTop || 0) + 1) {
                result.reachedBottom = true;
                break;
              }
              continue;
            }
            const perStep = Math.max(120, Math.floor(element.clientHeight * 0.8));
            const remainingDistance = nestedDistanceLimit - containerDistance;
            const nextTop = Math.min(bottomTop, currentTop + perStep, currentTop + remainingDistance);
            if (nextTop <= currentTop) break;
            element.scrollTop = nextTop;
            await pause();
            const moved = Math.max(0, (element.scrollTop || 0) - currentTop);
            if (moved <= 0) break;
            steps++;
            nestedSteps++;
            nestedDistance += moved;
            containerDistance += moved;
            result.distance += moved;
            result.steps++;
          }
          result.reachedBottom = result.reachedBottom ||
            (element.scrollTop || 0) + element.clientHeight >= (element.scrollHeight || 0) - 1;
          result.capped = !result.reachedBottom;
          return result;
        };
        const scrollHorizontal = async (element, index) => {
          const result = { index, distance: 0, steps: 0, reachedEnd: false, capped: false };
          const rtl = getComputedStyle(element).direction === "rtl";
          const range = Math.max(0, element.scrollWidth - element.clientWidth);
          const startLeft = rtl ? -range : 0;
          element.scrollLeft = startLeft;
          await pause();
          while (
            steps < stepLimit &&
            Date.now() - startedAt < durationLimit &&
            containerDistance < nestedDistanceLimit
          ) {
            const currentLeft = Number(element.scrollLeft) || 0;
            const currentRange = Math.max(0, element.scrollWidth - element.clientWidth);
            const endLeft = rtl ? 0 : currentRange;
            if (currentLeft >= endLeft - 1) {
              await pause(bottomSettle);
              const settledRange = Math.max(0, element.scrollWidth - element.clientWidth);
              const settledEnd = rtl ? 0 : settledRange;
              if (settledEnd <= (Number(element.scrollLeft) || 0) + 1) {
                result.reachedEnd = true;
                break;
              }
              continue;
            }
            const perStep = Math.max(120, Math.floor(element.clientWidth * 0.8));
            const remainingDistance = nestedDistanceLimit - containerDistance;
            const nextLeft = Math.min(endLeft, currentLeft + perStep, currentLeft + remainingDistance);
            if (nextLeft <= currentLeft) break;
            element.scrollLeft = nextLeft;
            await pause();
            const moved = (Number(element.scrollLeft) || 0) - currentLeft;
            if (moved <= 0) break;
            steps++;
            horizontalSteps++;
            horizontalDistance += moved;
            containerDistance += moved;
            result.distance += moved;
            result.steps++;
          }
          const endLeft = rtl ? 0 : Math.max(0, element.scrollWidth - element.clientWidth);
          result.reachedEnd = result.reachedEnd || (Number(element.scrollLeft) || 0) >= endLeft - 1;
          result.capped = !result.reachedEnd;
          return result;
        };

        let pendingNested = discoverNested();
        while (true) {
          if (pendingNested.length === 0) {
            pendingNested = discoverNested();
            if (pendingNested.length === 0) break;
          }
          if (containerVisited >= nestedContainerLimit) break;
          if (steps >= stepLimit || Date.now() - startedAt >= durationLimit || containerDistance >= nestedDistanceLimit) break;

          const record = pendingNested.shift();
          const element = record.element;
          if (!element.isConnected) continue;
          containerVisited++;
          element.style.setProperty("scroll-behavior", "auto", "important");
          element.style.setProperty("scroll-snap-type", "none", "important");
          try {
            element.scrollIntoView({ block: "nearest", inline: "nearest" });
            await pause();
            if (record.vertical) {
              record.verticalResult = await scrollVertical(element, record.index);
              nestedVisited++;
            }
            if (record.horizontal) {
              record.horizontalResult = await scrollHorizontal(element, record.index);
              horizontalVisited++;
            }
          } catch {
            if (record.vertical && !record.verticalResult) {
              nestedVisited++;
              record.verticalResult = { index: record.index, distance: 0, steps: 0, reachedBottom: false, capped: true };
            }
            if (record.horizontal && !record.horizontalResult) {
              horizontalVisited++;
              record.horizontalResult = { index: record.index, distance: 0, steps: 0, reachedEnd: false, capped: true };
            }
          }
        }

        const nestedDetected = [...nestedRecords.values()].filter((record) => record.vertical).length;
        const horizontalDetected = [...nestedRecords.values()].filter((record) => record.horizontal).length;
        const nestedSkipped = Math.max(0, nestedDetected - nestedVisited);
        const horizontalSkipped = Math.max(0, horizontalDetected - horizontalVisited);
        const nestedResults = [...nestedRecords.values()].flatMap((record) =>
          record.verticalResult ? [{
            index: record.verticalResult.index,
            distance: record.verticalResult.distance,
            steps: record.verticalResult.steps,
            reachedBottom: record.verticalResult.reachedBottom,
            capped: record.verticalResult.capped,
          }] : []
        );
        const horizontalResults = [...nestedRecords.values()].flatMap((record) =>
          record.horizontalResult ? [{
            index: record.horizontalResult.index,
            distance: record.horizontalResult.distance,
            steps: record.horizontalResult.steps,
            reachedEnd: record.horizontalResult.reachedEnd,
            capped: record.horizontalResult.capped,
          }] : []
        );
        const horizontalComplete = !nestedScanCapped &&
          nestedScanComplete &&
          horizontalSkipped === 0 &&
          horizontalResults.length === horizontalDetected &&
          horizontalResults.every((record) => record.reachedEnd);
        const documentHorizontalComplete = !documentHorizontalDetected ||
          documentHorizontalResult?.reachedEnd === true;
        const nestedComplete = !nestedScanCapped &&
          nestedScanComplete &&
          nestedSkipped === 0 &&
          nestedResults.length === nestedDetected &&
          nestedResults.every((record) => record.reachedBottom);
        const documentSteps = steps - nestedSteps - horizontalSteps - documentHorizontalSteps;
        return {
          scope: "document",
          distance,
          steps: documentSteps,
          elapsedMs: Date.now() - startedAt,
          reachedBottom,
          nested: {
            detected: nestedDetected,
            visited: nestedVisited,
            skipped: nestedSkipped,
            distance: nestedDistance,
            steps: nestedSteps,
            scannedNodes,
            scanCapped: nestedScanCapped,
            complete: nestedComplete,
            results: nestedResults,
          },
          horizontal: {
            detected: horizontalDetected,
            visited: horizontalVisited,
            skipped: horizontalSkipped,
            distance: horizontalDistance,
            steps: horizontalSteps,
            complete: horizontalComplete,
            results: horizontalResults,
          },
          documentHorizontal: {
            detected: documentHorizontalDetected ? 1 : 0,
            visited: documentHorizontalResult ? 1 : 0,
            skipped: documentHorizontalDetected && !documentHorizontalResult ? 1 : 0,
            distance: documentHorizontalDistance,
            steps: documentHorizontalSteps,
            complete: documentHorizontalComplete,
            results: documentHorizontalResult ? [{
              distance: documentHorizontalResult.distance,
              steps: documentHorizontalResult.steps,
              reachedEnd: documentHorizontalResult.reachedEnd,
              capped: documentHorizontalResult.capped,
            }] : [],
          },
          capped: !reachedBottom || !documentHorizontalComplete || !nestedComplete || !horizontalComplete,
        };
      } finally {
        for (const record of [...nestedRecords.values()].reverse()) {
          if (record.element.isConnected) {
            record.element.scrollTop = record.originalScrollTop;
            record.element.scrollLeft = record.originalScrollLeft;
            restoreStyleProperty(record.element.style, "scroll-behavior", record.originalScrollBehavior);
            restoreStyleProperty(record.element.style, "scroll-snap-type", record.originalScrollSnapType);
          }
        }
        window.scrollTo(startX, startY);
        restoreStyleProperty(root.style, "scroll-behavior", originalBehavior);
      }
    }, {
      distanceLimit,
      delay,
      stepLimit,
      bottomSettle,
      durationLimit,
      nestedDistanceLimit,
      nestedContainerLimit,
      nodeScanLimit,
    }),
    deadline,
    null,
  ).catch(() => null);
}

// Runs inside the page in ONE synchronous pass right before serialization:
// 1. canvas/WebGL → <img> snapshot (charts, order ladders, visualizations)
// 2. shadow roots → declarative <template shadowrootmode> (web components keep rendering)
// 3. images that never loaded → neutral placeholder block (no broken icons)
// 4. strip scripts/base/no-js, then serialize
function serializeEnhanced() {
  // 1. canvases → snapshots
  for (const c of document.querySelectorAll("canvas")) {
    try {
      const r = c.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) { c.remove(); continue; }
      const img = document.createElement("img");
      img.src = c.toDataURL("image/png");
      img.alt = "captured canvas";
      const cs = getComputedStyle(c);
      for (const p of ["display", "position", "inset", "top", "right", "bottom", "left", "width", "height",
        "minWidth", "minHeight", "maxWidth", "maxHeight", "margin", "verticalAlign", "transform",
        "zIndex", "borderRadius", "objectFit", "opacity", "visibility", "pointerEvents"]) {
        img.style[p] = cs[p];
      }
      if (cs.position === "static" && (!img.style.width || img.style.width === "auto")) img.style.width = r.width + "px";
      if (cs.position === "static" && (!img.style.height || img.style.height === "auto")) img.style.height = r.height + "px";
      img.setAttribute("data-cloner-snap", "1");
      c.replaceWith(img);
    } catch (e) { /* tainted canvas — leave as-is */ }
  }
  // 2. shadow roots → declarative templates (recursively; TreeWalker doesn't cross shadow boundaries)
  const attachShadows = (root) => {
    for (const el of root.querySelectorAll("*")) {
      if (el.shadowRoot) {
        try {
          const t = document.createElement("template");
          t.setAttribute("shadowrootmode", "open");
          t.innerHTML = el.shadowRoot.innerHTML;
          el.prepend(t);
          attachShadows(el.shadowRoot);
        } catch (e) {}
      }
    }
  };
  attachShadows(document);
  // 3. never-loaded images → hatch placeholder (keeps layout size, kills broken icon)
  for (const img of document.images) {
    try {
      if (img.hasAttribute("data-cloner-snap")) continue;
      if ((img.getAttribute("src") || "").startsWith("data:")) continue; // data URLs can't 404
      if (img.complete && img.naturalWidth > 0) continue;
      const r = img.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) continue;
      img.style.background = "repeating-linear-gradient(45deg,#e6e8ef 0 6px,#f3f4f8 6px 12px)";
      img.style.objectFit = img.style.objectFit || "contain";
      img.removeAttribute("src");
      img.removeAttribute("srcset");
    } catch (e) {}
  }
  // 4. serialize (self-contained — page.evaluate can't see other module functions)
  const clone = document.documentElement.cloneNode(true);
  const removedTags = new Set([
    "script", "noscript", "base",
    "iframe", "frame", "frameset", "object", "embed", "applet", "portal", "fencedframe",
  ]);
  const sanitizeSerializedTree = (root) => {
    for (const node of [...root.querySelectorAll("*")]) {
      const tag = node.tagName.toLowerCase();
      if (removedTags.has(tag)) {
        node.remove();
        continue;
      }
      if (tag === "meta" && (node.getAttribute("http-equiv") || "").trim().toLowerCase() === "refresh") {
        node.remove();
        continue;
      }
      for (const attribute of [...node.attributes]) {
        const name = attribute.name.toLowerCase();
        if ((name.startsWith("on") && name in node) || name === "srcdoc") node.removeAttribute(attribute.name);
      }
      // querySelectorAll does not descend into template.content, including the
      // declarative templates used above for open shadow roots.
      if (tag === "template") sanitizeSerializedTree(node.content);
    }
  };
  sanitizeSerializedTree(clone);
  const cls = (clone.getAttribute("class") || "").replace(/\bno-js\b/g, "").trim();
  if (cls) clone.setAttribute("class", cls);
  else clone.removeAttribute("class");
  clone.querySelectorAll("img").forEach((img) => {
    if (img.getAttribute("loading") === "lazy") img.removeAttribute("loading");
  });
  return "<!DOCTYPE html>\n" + clone.outerHTML;
}

function designTokens() {
  const cs = (el) => (el ? getComputedStyle(el) : null);
  const pick = (el, p) => (cs(el) ? cs(el)[p] : null);
  const body = document.body;
  const h1 = document.querySelector("h1,h2");
  const btn = [...document.querySelectorAll("a,button,input[type=submit]")].find(
    (e) => e.offsetParent && pick(e, "backgroundColor") !== "rgba(0, 0, 0, 0)",
  );
  return {
    url: location.href,
    title: document.title,
    bodyBg: pick(body, "backgroundColor"),
    bodyColor: pick(body, "color"),
    bodyFont: pick(body, "fontFamily"),
    headingFont: h1 ? `${pick(h1, "fontFamily")} | ${pick(h1, "fontSize")} ${pick(h1, "fontWeight")}` : null,
    buttonBg: pick(btn, "backgroundColor"),
    buttonColor: pick(btn, "color"),
    accentSample: pick(document.querySelector("a"), "color"),
  };
}

// identify the frontend stack so the clone preserves the original technology
// choices (React → React, Vue → Vue …). Runtime fiber/props keys are the
// reliable signal; meta tags and globals cover the meta-frameworks.
function detectStack() {
  const w = window;
  const out = { framework: "unknown", buildTool: null, signals: {} };
  try {
    // React attaches fiber keys to RENDERED elements — they don't necessarily sit
    // on the mount node's first child, so sample a spread of elements
    const sample = [...document.querySelectorAll("body *")].slice(0, 60);
    const hasReact = sample.some((el) => Object.keys(el).some((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactProps$")));
    if (hasReact || w.__REACT_DEVTOOLS_GLOBAL_HOOK__?.renderers?.size) {
      out.framework = "React";
      out.signals.reactFiber = true;
    }
    if (w.__NEXT_DATA__ || document.querySelector("#__next")) { out.framework = "Next.js (React)"; out.signals.next = true; }
    if (w.__NUXT__ || document.querySelector("[data-v-app], #__nuxt")) { out.framework = out.framework === "React" ? "React" : "Nuxt (Vue)"; out.signals.vue = true; }
    else if (keys.some((k) => k.startsWith("__vue__")) || w.__VUE__) { out.framework = "Vue"; out.signals.vue = true; }
    const ngv = document.querySelector("[ng-version]");
    if (ngv) { out.framework = "Angular " + ngv.getAttribute("ng-version"); out.signals.angular = true; }
    if (w.jQuery?.fn?.jquery) { out.signals.jquery = w.jQuery.fn.jquery; if (out.framework === "unknown") out.framework = "jQuery " + w.jQuery.fn.jquery; }
    if (w.__SVELTE__) { out.framework = "Svelte"; out.signals.svelte = true; }
    const scripts = [...document.scripts].map((s) => s.src || "");
    if (scripts.some((s) => /chunk|vendor|runtime\./.test(s))) out.buildTool = "webpack-style chunked bundles";
    if (scripts.some((s) => /\/@vite\/|\.vite\//.test(s))) out.buildTool = "vite";
    // source availability: are .js maps published? (frameworks rarely ship source;
    // when they do, the cloner downloads and inspects it — see assets/data)
    out.signals.scriptBundles = scripts.filter(Boolean).length;
  } catch {}
  return out;
}

// fidelity tokens for image-to-code work: the EXACT color/typography/spacing
// distribution of the live page (frequency-ranked, not a sample of one node)
function designTokensV2() {
  const freq = { colors: {}, backgrounds: {}, fonts: {}, fontSizes: {}, spacing: {}, radii: {} };
  try {
    const els = document.querySelectorAll("body *");
    const step = Math.max(1, Math.floor(els.length / 3500));
    for (let i = 0; i < els.length; i += step) {
      const el = els[i];
      const cs = getComputedStyle(el);
      if (cs.color) freq.colors[cs.color] = (freq.colors[cs.color] || 0) + 1;
      if (cs.backgroundColor && cs.backgroundColor !== "rgba(0, 0, 0, 0)") freq.backgrounds[cs.backgroundColor] = (freq.backgrounds[cs.backgroundColor] || 0) + 1;
      const f = (cs.fontFamily || "").split(",")[0].replace(/["']/g, "");
      if (f) freq.fonts[f] = (freq.fonts[f] || 0) + 1;
      if (cs.fontSize) freq.fontSizes[cs.fontSize] = (freq.fontSizes[cs.fontSize] || 0) + 1;
      if (cs.margin && cs.margin !== "0px") freq.spacing[cs.margin] = (freq.spacing[cs.margin] || 0) + 1;
      if (cs.borderRadius && cs.borderRadius !== "0px") freq.radii[cs.borderRadius] = (freq.radii[cs.borderRadius] || 0) + 1;
    }
  } catch {}
  const top = (o, n = 12) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n);
  return {
    colors: top(freq.colors),
    backgrounds: top(freq.backgrounds),
    fonts: top(freq.fonts, 6),
    fontSizes: top(freq.fontSizes, 10),
    spacing: top(freq.spacing, 12),
    radii: top(freq.radii, 8),
  };
}

// discover same-site tabs to clone (nav + visible links). Same registrable domain
// counts as same-site (e.g. trader.x.com + www.x.com clone into one output).
export async function discoverTabs(page, registrable, max) {
  const links = await probeDeadline(
    page
      .evaluate((registrable) => {
        const norm = (u) => {
          const x = new URL(u, location.href);
          x.hash = "";
          if (x.pathname.endsWith("/index.html")) x.pathname = x.pathname.slice(0, -"index.html".length);
          if (x.pathname.length > 1 && x.pathname.endsWith("/")) x.pathname = x.pathname.slice(0, -1);
          x.search = "";
          return x.href.replace(/\/$/, "");
        };
        const sameSite = (host) => host === registrable || host.endsWith("." + registrable);
        const seen = new Set([norm(location.href)]);
        const out = [];
        const links = [...document.querySelectorAll("a[href]")]
          .filter((a) => a.offsetParent || a.closest("nav,header"))
          .map((a) => a.href);
        for (const href of links) {
          try {
            const u = new URL(href, location.href);
            if (!sameSite(u.hostname)) continue;
            if (/\.(png|jpe?g|pdf|zip|svg|mp4|webm|woff2?|css|js)(\?|$)/i.test(u.pathname)) continue;
            const s = norm(href);
            if (!seen.has(s)) {
              seen.add(s);
              out.push(s);
            }
          } catch {}
        }
        // prefer nav-like short paths first
        out.sort((a, b) => a.split("/").length - b.split("/").length || a.length - b.length);
        return out;
      }, registrable)
      .catch(() => []),
    8000,
    [],
  );
  return links.slice(0, max - 1);
}

// task 3.4.x fix (part 2): carousels (Swiper etc.) auto-advance between captures,
// so every capture/render sees a different slide — distinct DOM signatures (12
// "distinct" states for one Tradovate view) and huge pixel drift (slide
// misalignment reads as 60%+ diff). Freeze them deterministically: stop autoplay,
// jump to slide 0, and pause CSS animations so capture and verify align.
async function freezeDynamicUi(page) {
  await page
    .evaluate(() => {
      try {
        for (const el of document.querySelectorAll(".swiper, [class*='swiper']")) {
          const sw = el.swiper;
          if (sw) {
            try { sw.autoplay && sw.autoplay.stop && sw.autoplay.stop(); } catch {}
            try { sw.slideTo && sw.slideTo(0, 0); } catch {}
          }
        }
        const style = document.createElement("style");
        style.id = "cloner-freeze-style";
        // complete animations INSTANTLY (0.001s) rather than pausing: paused
        // entrance fades freeze content at opacity:0 (invisible clone); instant
        // completion lands the final visible state
        style.textContent = "*,*::before,*::after{animation-duration:0.001s !important;animation-delay:0s !important;transition:none !important;scroll-behavior:auto !important}";
        document.head.appendChild(style);
        window.scrollTo(0, 0);
      } catch {}
    })
    .catch(() => {});
}

// Await every CSS background-image url() + any <img> still in-flight, capped.
// Fixes clones whose hero/carousel sections baked the pre-load fallback color
// into styles.css because the capture raced the art (Tradovate blue-screen bug).
async function waitForPageArtLoaded(page, capMs = 9000) {
  await page
    .evaluate(async (cap) => {
      const urls = new Set();
      for (const el of document.querySelectorAll("*")) {
        const bi = getComputedStyle(el).backgroundImage;
        if (bi && bi !== "none") {
          for (const m of bi.matchAll(/url\((['"]?)([^)'"]+)\1\)/g)) {
            const u = m[2];
            if (u && !u.startsWith("data:")) urls.add(u);
          }
        }
      }
      const load = (u) => new Promise((res) => { const x = new Image(); x.onload = x.onerror = res; x.src = u; });
      const pending = [...document.images].filter((i) => !i.complete || i.naturalWidth === 0);
      const jobs = [...urls].slice(0, 150).map(load).concat(
        pending.map((i) => new Promise((res) => { i.onload = i.onerror = res; setTimeout(res, 3500); })),
      );
      await Promise.race([Promise.all(jobs), new Promise((res) => setTimeout(res, cap))]);
    }, capMs)
    .catch(() => {});
}

// task 3.4.x (user directive: "playwright scroll + click every button first, THEN
// capture"): click every safe pre-marked trigger with an Escape reset so
// progressively-mounted content (lazy sections, tab panels, consent-gated UI) is
// fully expanded BEFORE the clone freezes the page. Without this the clone froze
// the initial mount stage (3 buttons instead of 16 — the Tradovate
// "only 1 page, incomplete" complaint). Overlays are reset after each click; the
// frozen page stays pre-exploration in the recorded sense.
async function expandViaTriggers(page, preMarked, { max = 50, waitMs = 450 } = {}) {
  const ids = (preMarked || []).map((t) => (t && t.id) || t).filter(Boolean).slice(0, max);
  let expanded = 0;
  for (const id of ids) {
    try {
      const ok = await page.evaluate((tid) => {
        const el = document.querySelector(`[data-cloner-trigger="${tid}"]`);
        if (!el) return false;
        el.scrollIntoView({ block: "center" });
        el.click();
        return true;
      }, id).catch(() => false);
      if (!ok) continue;
      await page.waitForTimeout(waitMs);
      await page.keyboard.press("Escape").catch(() => {});
      await page.evaluate(() => {
        document.querySelectorAll("[data-cloner-overlay],[data-cloner-module]").forEach((n) => n.remove());
      }).catch(() => {});
      expanded++;
    } catch {}
  }
  return expanded;
}

// render a local clone for polish comparison
export async function renderCloneScreenshot(browser, htmlPath, viewport) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  await page.goto("file:///" + htmlPath.replace(/\\/g, "/"), { waitUntil: "networkidle", timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(700);
  // freeze carousels/animations so the verify render shows the SAME slide-0 state
  // the frozen reference captured — otherwise autoplay drift reads as pixel diff
  await freezeDynamicUi(page);
  const shot = await page.screenshot({ fullPage: true }).catch(() => null);
  await ctx.close();
  return shot;
}
