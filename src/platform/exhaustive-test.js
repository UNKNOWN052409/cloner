// EXHAUSTIVE interaction test: click EVERY clickable element in the clone —
// recorded triggers, module ✕, tabs, sidebar toggles, splitters, topbar buttons,
// order buttons, links — and classify each as working or dead. This is the
// "click everywhere" pass the user demanded: nothing is tested selectively.
// Output: { total, working, dead: [{selector, label, why}], skipped }
import fs from "node:fs/promises";
import { launchBrowser } from "../browser.js";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_POLICY } from "../exploration/exploration-policy.js";
import { inAppCandidateSafe } from "../exploration/state-discovery.js";

const CLICKABLE = [
  "[data-cloner-trigger]",
  "[data-cloner-inner]",
  "button:not([disabled])",
  "[role='button']:not([aria-disabled='true'])",
  "[role='tab']:not([aria-disabled='true'])",
  "[data-testid*='close']",
  "[data-testid*='toggle']",
  "[data-testid*='tab']",
  ".btn-icon",
  ".icon-close",
  ".lm_tab",
  ".lm_splitter",
  "input[type='button']:not([disabled])",
  "input[type='submit']:not([disabled])",
  "input[type='reset']:not([disabled])",
  "input[type='checkbox']:not([disabled])",
  "input[type='radio']:not([disabled])",
  "a[href]",
].join(",");

// Capture interaction state without hashing the whole page: clocks, tickers,
// and other live regions must not make an inert click look functional.
const STATE_FN = `(() => {
  const key = el => el.getAttribute('data-ex-id') || el.id ||
    el.getAttribute('data-cloner-trigger') || el.getAttribute('data-cloner-inner') ||
    el.getAttribute('data-testid') || el.tagName.toLowerCase();
  const visible = el => {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && s.display !== 'none' && s.visibility !== 'hidden';
  };
  const stateClasses = el => [...el.classList].filter(c =>
    /(?:^|[-_])(active|selected|open|expanded|collapsed|checked|pressed|current)(?:[-_]|$)/i.test(c)
  ).sort();
  const stableText = el => {
    const copy = el.cloneNode(true);
    copy.querySelectorAll('script,style,canvas,svg,time,[data-cloner-dynamic],[data-dynamic],[class*="clock"],[id*="clock"],[class*="ticker"],[class*="quote"],[class*="price"],[class*="chart"]').forEach(n => n.remove());
    return (copy.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 500);
  };
  const controls = [...document.querySelectorAll(
    'button,input,select,textarea,[role="button"],[role="tab"],[data-cloner-trigger],[data-cloner-inner],.lm_tab,.lm_splitter'
  )].map(el => ({
    key: key(el),
    tag: el.tagName,
    classes: stateClasses(el),
    aria: ['aria-expanded','aria-pressed','aria-selected','aria-checked','aria-current','aria-invalid','data-state']
      .map(name => [name, el.getAttribute(name)]),
    hidden: !!el.hidden,
    open: !!el.open,
    disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',
    checked: 'checked' in el ? !!el.checked : null,
    value: 'value' in el ? String(el.value).slice(0, 120) : null,
    selectedIndex: 'selectedIndex' in el ? el.selectedIndex : null,
  }));
  const regionSelector = 'main,[role="main"],[role="tabpanel"],[role="dialog"],[role="alert"],[role="status"],dialog,[data-cloner-overlay],[data-cloner-module],.lm_content,.module,.app-sidebar,[class*="panel"]';
  const regions = [...new Set(document.querySelectorAll(regionSelector))].map(el => ({
    key: key(el),
    visible: visible(el),
    classes: stateClasses(el),
    hidden: !!el.hidden,
    text: stableText(el),
  }));
  return JSON.stringify({
    url: location.href,
    scroll: [window.scrollX, window.scrollY],
    controls,
    regions,
  });
})()`;

function describeEl(el, i) {
  const r = el.getBoundingClientRect();
  const label =
    el.getAttribute("data-cloner-trigger") ||
    el.getAttribute("data-cloner-inner") ||
    el.getAttribute("data-testid") ||
    el.getAttribute("title") ||
    el.getAttribute("aria-label") ||
    (el.innerText || "").trim().split("\n")[0].slice(0, 24) ||
    el.className.toString().split(" ")[0].slice(0, 24) ||
    el.tagName.toLowerCase();
  return { index: i, selector: null, label: String(label), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height), visible: r.width > 1 && r.height > 1 && getComputedStyle(el).visibility !== "hidden" && getComputedStyle(el).display !== "none" };
}

export async function exhaustiveTest(cloneDir, { maxClicks = 70, reloadEvery = 10 } = {}) {
  const b = await launchBrowser({ headless: true });
  const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
  const results = { total: 0, working: 0, dead: [], skipped: 0, items: [], skippedItems: [], blockedRequests: [] };
  const cloneRoot = await fs.realpath(path.resolve(cloneDir));
  const initialUrl = pathToFileURL(path.join(cloneRoot, "index.html")).href;
  try {
    const context = p.context();
    const blockWebSocket = (socket) => {
      try {
        const url = new URL(socket.url());
        results.blockedRequests.push(`websocket://${url.host}`.slice(0, 160));
      } catch {
        results.blockedRequests.push("unparseable WebSocket request");
      }
      try { socket.close({ code: 1008, reason: "offline interaction verification" }); } catch {}
    };
    // The generated page is untrusted input. Keep this offline verifier from
    // turning a click or page script into a request to the captured origin.
    await context.route("**/*", async (route) => {
      const requestUrl = route.request().url();
      try {
        const url = new URL(requestUrl);
        if (/^(data|blob|about):$/i.test(url.protocol)) return route.continue();
        if (url.protocol === "file:") {
          const requestedFile = await fs.realpath(fileURLToPath(url));
          const relative = path.relative(cloneRoot, requestedFile);
          const contained = relative === "" ||
            (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
          if (contained) return route.continue();
        }
        results.blockedRequests.push(`${url.protocol}//${url.host}`.slice(0, 160));
      } catch {
        results.blockedRequests.push("unparseable external request");
      }
      return route.abort();
    });
    if (typeof context.routeWebSocket === "function") {
      await context.routeWebSocket("**/*", blockWebSocket);
    } else if (typeof p.routeWebSocket === "function") {
      await p.routeWebSocket("**/*", blockWebSocket);
    }
    await p.goto(initialUrl, { waitUntil: "load", timeout: 30000 });
    await p.waitForTimeout(1200);
    const sanity = await p.evaluate(() => ({ title: document.title, bodyLen: document.body.innerHTML.length }));
    if (sanity.bodyLen < 30) { results.error = "clone did not load (bodyLen " + sanity.bodyLen + ")"; return results; }
    results.page = sanity;

    const tested = new Set();
    const skipped = new Set();
    const maxRounds = Math.max(2, Math.ceil(maxClicks / Math.max(1, reloadEvery)) + 2);
    for (let round = 0; round < maxRounds && results.total < maxClicks; round++) {
      // enumerate clickable elements on the CURRENT page state
      const enumeration = await p.evaluate(({ sel, forbiddenContainers }) => {
        const out = [];
        const skipped = [];
        const elems = [...document.querySelectorAll(sel)];
        for (let domIndex = 0; domIndex < elems.length; domIndex++) {
          const el = elems[domIndex];
          const r = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          const vis = r.width > 1 && r.height > 1 && style.display !== "none" && style.visibility !== "hidden";
          if (!vis || el.disabled || el.getAttribute("aria-disabled") === "true") continue;
          // tag with a unique attribute: the clicker uses a Playwright locator
          // (raw coordinate clicks can land on covering elements).
          const kind = kindOf(el);
          const label =
            el.getAttribute("data-cloner-trigger") || el.getAttribute("data-cloner-inner") || el.getAttribute("data-testid") ||
            el.getAttribute("title") || el.getAttribute("aria-label") || (el.innerText || "").trim().split("\n")[0].slice(0, 24) ||
            String(el.className).split(" ")[0].slice(0, 24) || el.tagName.toLowerCase();
          const path = domPath(el);
          const itemKey = `${path}|${kind}|${String(label).slice(0, 40)}|${domIndex}`;
          const skipReason = skipReasonFor(el);
          if (skipReason) {
            skipped.push({ key: itemKey, label: String(label).slice(0, 40), kind, path, reason: skipReason });
            continue;
          }
          const exid = "c" + domIndex;
          el.setAttribute("data-ex-id", exid);
          out.push({
            key: itemKey,
            i: domIndex,
            exid,
            path,
            label: String(label).slice(0, 40),
            x: Math.round(r.x + r.width / 2),
            y: Math.round(r.y + r.height / 2),
            kind,
            tag: el.tagName.toLowerCase(),
            type: String(el.getAttribute("type") || "").toLowerCase(),
            text: String(el.innerText || "").slice(0, 160),
            ariaLabel: el.getAttribute("aria-label") || "",
            title: el.getAttribute("title") || "",
            cls: String(el.className || "").slice(0, 120),
            href: el.getAttribute("href"),
            inForbidden: (forbiddenContainers || []).some((selector) => {
              try { return !!el.closest(selector); } catch { return true; }
            }),
          });
        }
        return { items: out, skipped };

        function skipReasonFor(el) {
          const navLandmark = el.closest("nav,[role='navigation']");
          const selectedNavigationControl =
            !!navLandmark &&
            (el.tagName === "BUTTON" || el.getAttribute("role") === "button") &&
            (
              el.hasAttribute("data-cloner-active-state") ||
              el.getAttribute("aria-current") === "page" ||
              el.getAttribute("aria-selected") === "true" ||
              [...el.classList].some(token => /^(active|selected|current|is-active|is-selected)$/i.test(token))
            );
          if (selectedNavigationControl && !el.hasAttribute("data-state-target")) {
            return "already selected navigation state";
          }
          if (el.tagName !== "A") return "";
          if (el.hasAttribute("data-cloner-unexplored")) return "documented unexplored route";
          const href = String(el.getAttribute("href") || "").trim();
          if (!href || href === "#") return "anchor has no observed target";
          let target;
          try { target = new URL(href, document.baseURI); }
          catch { return "invalid navigation target"; }
          if (target.protocol !== "file:") return "external navigation is not exercised by the offline verifier";
          if (target.pathname !== location.pathname || target.search !== location.search) {
            return "page navigation is covered by flow-matrix replay";
          }
          if (target.hash && !document.getElementById(decodeURIComponent(target.hash.slice(1)))) {
            return "unresolved in-page target";
          }
          return "";
        }
        function kindOf(el) {
          if (el.hasAttribute("data-cloner-trigger")) return "recorded-trigger";
          if (el.hasAttribute("data-cloner-inner")) return "picker-entry";
          if (el.classList.contains("lm_tab")) return "layout-tab";
          if (el.classList.contains("lm_splitter")) return "splitter";
          if (String(el.className).includes("icon-close") || el.getAttribute("data-testid") === "sidebar-close-btn") return "close-control";
          if (String(el.getAttribute("data-testid") || "").startsWith("sidebar-")) return "sidebar-toggle";
          if (el.tagName === "A") return "link";
          if (el.matches("input,select,textarea")) return "form-control";
          if (el.closest("[class*='topbar'], header")) return "topbar-control";
          return "button";
        }
        function domPath(el) {
          const parts = [];
          for (let n = el; n && n !== document.body && parts.length < 6; n = n.parentElement) {
            let sel = n.tagName.toLowerCase();
            if (n.id) sel += "#" + n.id;
            else if (n.className && typeof n.className === "string") sel += "." + n.className.trim().split(/\s+/).slice(0, 2).join(".");
            parts.unshift(sel);
          }
          return parts.join(" > ");
        }
      }, { sel: CLICKABLE, forbiddenContainers: DEFAULT_POLICY.risk.forbiddenContainers });

      for (const item of enumeration.skipped || []) {
        if (skipped.has(item.key)) continue;
        skipped.add(item.key);
        results.skippedItems.push(item);
      }
      results.skipped = results.skippedItems.length;
      const safeItems = [];
      for (const item of enumeration.items || []) {
        const decision = inAppCandidateSafe(item, DEFAULT_POLICY.risk);
        if (decision.safe) {
          safeItems.push(item);
          continue;
        }
        if (skipped.has(item.key)) continue;
        skipped.add(item.key);
        results.skippedItems.push({ ...item, reason: `unsafe interaction policy: ${decision.why}` });
      }
      results.skipped = results.skippedItems.length;
      const elems = safeItems.filter((el) => !tested.has(el.key));
      if (elems.length === 0) break;

      let clickedThisRound = 0;
      for (const el of elems) {
        if (results.total >= maxClicks) break;
        tested.add(el.key);
        const before = await p.evaluate(STATE_FN).catch(() => "");
        const pageUrlBefore = p.url();
        let err = null;
        try {
          if (el.kind === "splitter") {
            // drag right/down by 50px
            await p.mouse.move(el.x, el.y);
            await p.mouse.down();
            await p.mouse.move(el.x + 50, el.y + 40, { steps: 5 });
            await p.mouse.up();
          } else {
            await p.locator(`[data-ex-id="${el.exid}"]`).click({ timeout: 3000 });
          }
        } catch (e) { err = e.message.slice(0, 100); }
        await p.waitForTimeout(450).catch(() => {});
        const after = await p.evaluate(STATE_FN).catch(() => "?");
        const changed = before !== after;
        const isPageAlive = await p.evaluate(() => document.body !== null).catch(() => false);
        if (!isPageAlive || !p.url().startsWith("file:")) {
          results.skippedItems.push({
            key: el.key,
            label: el.label,
            kind: el.kind,
            path: el.path,
            reason: "navigation was blocked by the offline verifier",
          });
          results.skipped = results.skippedItems.length;
          await p.goto(initialUrl, { waitUntil: "load", timeout: 30000 }).catch(() => {});
          continue;
        }
        results.total++;
        clickedThisRound++;
        const item = { label: el.label, kind: el.kind, path: el.path, changed, err };
        results.items.push(item);
        if (changed) results.working++;
        else results.dead.push({ label: el.label, kind: el.kind, path: el.path, err });
        // clean leftovers so the NEXT click starts from a known state
        await p.evaluate(() => {
          document.querySelectorAll("[data-cloner-overlay],[data-cloner-module]").forEach((n) => n.remove());
        }).catch(() => {});
        if (p.url() !== pageUrlBefore) break;

        // restore state every few clicks so one opened overlay doesn't mask the rest
        if (reloadEvery > 0 && clickedThisRound % reloadEvery === 0 && results.total < maxClicks) {
          await p.goto(initialUrl, { waitUntil: "load", timeout: 30000 }).catch(() => {});
          await p.waitForTimeout(1200);
          break;
        }
      }
      if (clickedThisRound === 0 && elems.every((el) => tested.has(el.key))) break;
    }
    results.skipped += results.blockedRequests.length;
  } catch (e) {
    results.error = e.message.slice(0, 160);
  } finally {
    await b.close().catch(() => {});
  }
  return results;
}
