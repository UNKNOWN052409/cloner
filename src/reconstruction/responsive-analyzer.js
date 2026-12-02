// Responsive reconstruction (task 3.4.7): infer breakpoint-driven layout rules
// from CAPTURED per-viewport element evidence instead of a single desktop
// snapshot, and emit CSS media queries keyed to breakpoints derived BETWEEN the
// observed viewport widths (never arbitrary framework defaults).
//
// Evidence sources (both normalize into the same per-viewport element-set shape
// that inferResponsiveRules(sets, opts) consumes):
//  - pages/<pageId>/responsive.json — written by the exploration pipeline for
//    every explored route at each non-primary policy viewport. Captures include
//    element identity, display, rects, parent relationships, ordering, and
//    optional screenshots; the primary viewport remains in dom.json.
//  - capturePerViewportEvidence(page, viewports) — the shared capture path used
//    by both the pipeline and offline reconstruction tests, including
//    display:none elements and optional screenshots.
//
// Uncertainty contract (hard):
//  - fewer than 2 viewports of evidence → NO media queries at all;
//  - elements not matched across viewports (or matched ambiguously) produce no
//    rules — they are reported in `unmatched`;
//  - a changed state with no wider base observation to bracket it (change holds
//    at every observed width) gets no breakpoint — reported in `notes`;
//  - elements hidden at the base viewport are absent from dom.json (the DOM
//    extractor skips sub-2px boxes, src/intelligence/dom-extractor.js:19), so a
//    show-flip is only emitted when the element resolves to a captured clone
//    element (.cx-N); otherwise it is recorded, never fabricated.
//
// Mobile-specific mapping (ask step 2): a collapsed navigation (hamburger) whose
// trigger control is captured is mapped onto the runtime's EXISTING sidebar
// wiring (src/runtimeTemplate.js:276-285 — data-testid="sidebar-*" toggles the
// inline display of [class*='app-sidebar'] elements): augmentProjectWithResponsive
// stamps the trigger with data-testid="sidebar-nav-toggle", adds the app-sidebar
// class token to the collapsible menu, and ships runtime/responsive.js, which
// keeps the menu hidden by INLINE display inside its breakpoint band so the
// existing runtime toggle can reveal and re-hide it. Hidden sidebars are
// reported in `sidebars` with the same wiring note (the runtime's close/toggle
// handlers already target [class*='sidebar'] — src/runtimeTemplate.js:159,271).
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DEFAULT_POLICY } from "../exploration/exploration-policy.js";

// width-change guardrails: an element counts as discretely resized (vs fluid
// scaling with the viewport) when its width ratio deviates from the viewport
// ratio by >= 30%, and the step differs from the previously emitted value by
// > 8px. Fluid containers (width tracking the viewport) never emit rules.
export const WIDTH_DEVIATION = 0.3;
export const WIDTH_MIN_DELTA = 8;
export const NATURAL_HEIGHT_DELTA = 2;
const REPLACED_WIDTH_TAGS = new Set(["canvas", "embed", "iframe", "img", "input", "object", "select", "svg", "textarea", "video"]);

const MAX_CAPTURE_ELEMENTS = 400;
const MAX_CAPTURE_DEPTH = 14;

function captureDeadlineAt(opts) {
  if (opts.deadlineAt === null || opts.deadlineAt === undefined) return null;
  const deadlineAt = Number(opts.deadlineAt);
  return Number.isFinite(deadlineAt) ? deadlineAt : null;
}

async function runWithinCaptureBudget(operation, opts) {
  const deadlineAt = captureDeadlineAt(opts);
  const remainingMs = deadlineAt !== null
    ? Math.max(0, deadlineAt - Date.now())
    : Number.POSITIVE_INFINITY;
  if (opts.signal?.aborted || remainingMs <= 0) return { status: "budget" };
  if (!Number.isFinite(remainingMs) && !opts.signal) {
    try { return { status: "ok", value: await operation() }; }
    catch (error) { return { status: "error", error }; }
  }
  let timer = null;
  let abortHandler = null;
  const stopped = new Promise((resolve) => {
    if (Number.isFinite(remainingMs)) timer = setTimeout(() => resolve({ status: "budget" }), remainingMs);
    if (opts.signal) {
      abortHandler = () => resolve({ status: "budget" });
      opts.signal.addEventListener("abort", abortHandler, { once: true });
    }
  });
  const pending = Promise.resolve().then(operation).then(
    (value) => ({ status: "ok", value }),
    (error) => ({ status: "error", error }),
  );
  const result = await Promise.race([pending, stopped]);
  if (timer) clearTimeout(timer);
  if (abortHandler) opts.signal.removeEventListener("abort", abortHandler);
  return result;
}

// ---------- element identity (stable across viewports) ----------

const normTag = (tag) => String(tag || "").toLowerCase().trim() || "*";

const classTokens = (cls) => String(cls || "").trim().split(/\s+/).filter(Boolean);
const normalizedElementText = (el) => String(el?.text || "").replace(/\s+/g, " ").trim().toLowerCase();
const identityDigest = (kind, value) =>
  kind + ":" + createHash("sha256").update(String(value)).digest("hex").slice(0, 20);
const identityForElement = (el) => {
  if (classTokens(el?.cls).length) return "";
  if (el?.id) return identityDigest("id", String(el.id).trim());
  if (el?.testid) return identityDigest("testid", String(el.testid).trim());
  const text = normalizedElementText(el);
  return text ? identityDigest("text", text.slice(0, 80)) : "";
};

// Cross-viewport identity: "tag.token1.token2..." with the class tokens sorted
// so "sidebar container" and "container sidebar" match. Elements without a tag
// (responsive.json containers) get "*" and are matched via tokenSetKey.
export function keyOf(tag, cls, identity = "") {
  const toks = [...new Set(classTokens(cls))].sort();
  const suffix = typeof identity === "string" && identity.trim()
    ? "#" + encodeURIComponent(identity.trim())
    : "";
  return normTag(tag) + "." + toks.join(".") + suffix;
}

export const responsiveElementKey = (el) => keyOf(el?.tag, el?.cls, identityForElement(el));
const keyForElement = responsiveElementKey;
const evidenceKey = (el) => typeof el?.key === "string" && el.key ? el.key : keyForElement(el);

// Repeated components often share the same tag and classes (for example,
// several article.card elements). Keep their ordinary signature when unique,
// but use the captured structural path to disambiguate duplicates. Paths
// contain no page text and remain stable when CSS changes layout or visual
// order. If a viewport's structure differs, keys stop matching and inference
// preserves that uncertainty.
export function responsiveKeysForElements(elements) {
  const baseKeys = elements.map(keyForElement);
  const counts = new Map();
  const pathCounts = new Map();
  for (let index = 0; index < elements.length; index++) {
    const key = baseKeys[index];
    counts.set(key, (counts.get(key) || 0) + 1);
    const domPath = String(elements[index]?.domPath || "").trim();
    if (domPath) {
      const scoped = key + "@dom:" + domPath;
      pathCounts.set(scoped, (pathCounts.get(scoped) || 0) + 1);
    }
  }
  return baseKeys.map((key, index) => {
    if ((counts.get(key) || 0) < 2) return key;
    const domPath = String(elements[index]?.domPath || "").trim();
    const scoped = key + "@dom:" + domPath;
    return domPath && pathCounts.get(scoped) === 1 ? scoped : key;
  });
}

const tokenSetKey = (cls) => "*." + [...new Set(classTokens(cls))].sort().join(".");

// ---------- rich per-viewport capture (Playwright side) ----------

// capturePerViewportEvidence(page, viewports) → per-viewport element sets.
// Runs the SAME normalization as the pipeline evidence: { viewport, width,
// height, elements: [{ key, tag, cls, display, minHeight, rect, text, id,
// testid, role, parentKey, gridTemplateColumns, flexDirection }] }.
// Unlike the DOM extractor (dom-extractor.js:19 skips sub-2px boxes) this
// capture RECORDS display:none elements (without descending into them) so that
// hide/show flips are observable at every viewport.
export async function capturePerViewportEvidence(page, viewports, opts = {}) {
  const waitMs = opts.waitMs ?? 650;
  const original = page.viewportSize();
  const sets = [];
  const remaining = () => {
    if (opts.signal?.aborted) return 0;
    const deadlineAt = captureDeadlineAt(opts);
    return deadlineAt !== null
      ? Math.max(0, deadlineAt - Date.now())
      : Number.POSITIVE_INFINITY;
  };
  try {
    for (const vp of viewports) {
      if (remaining() <= 0) break;
      const resize = await runWithinCaptureBudget(
        () => page.setViewportSize({ width: vp.width, height: vp.height }),
        opts,
      );
      if (resize.status !== "ok") break;
      const settleBudgetMs = remaining();
      if (settleBudgetMs <= 0) break;
      const wait = await runWithinCaptureBudget(
        () => page.waitForTimeout(Math.min(waitMs, settleBudgetMs)),
        opts,
      ); // reflow + media-query re-evaluation
      if (wait.status !== "ok") break;
      if (remaining() <= 0) break;
      const evaluation = await runWithinCaptureBudget(() => page.evaluate(({ maxElements, maxDepth }) => {
        const out = [];
        const walk = (el, depth, parentIdx) => {
          if (out.length >= maxElements || depth > maxDepth) return;
          const tag = el.tagName.toLowerCase();
          if (["script", "style", "link", "meta", "noscript", "head", "template"].includes(tag)) return;
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          const domPath = [];
          for (let current = el; current && current !== document.body; current = current.parentElement) {
            const parent = current.parentElement;
            if (!parent) break;
            domPath.push(Array.prototype.indexOf.call(parent.children, current));
          }
          domPath.reverse();
          const rec = {
            parentIdx,
            domPath: domPath.join("."),
            tag,
            cls: String(el.getAttribute("class") || "").trim().slice(0, 80),
            display: cs.display,
            margin: cs.margin,
            padding: cs.padding,
            fontSize: cs.fontSize,
            lineHeight: cs.lineHeight,
            minHeight: cs.minHeight !== "0px" ? cs.minHeight : null,
            rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
            // Keep the identity prefix identical to dom-extractor's bounded
            // source text. keyForElement hashes the first 80 normalized chars;
            // truncating this capture at 60 made long classless elements fail
            // to resolve back to their generated .cx-N selector.
            text: el.children.length === 0 ? String(el.innerText || "").trim().slice(0, 2000) : "",
            id: el.id || null,
            testid: el.getAttribute("data-testid"),
            role: el.getAttribute("role"),
            gridTemplateColumns: cs.display.includes("grid") ? cs.gridTemplateColumns : null,
            flexDirection: cs.display.includes("flex") ? cs.flexDirection : null,
            columnGap: ["flex", "grid"].some((kind) => cs.display.includes(kind)) && cs.columnGap !== "normal" ? cs.columnGap : null,
            rowGap: ["flex", "grid"].some((kind) => cs.display.includes(kind)) && cs.rowGap !== "normal" ? cs.rowGap : null,
          };
          const idx = out.push(rec) - 1;
          if (cs.display !== "none") for (const child of el.children) walk(child, depth + 1, idx);
        };
        for (const child of document.body.children) walk(child, 1, -1);
        return { innerWidth, innerHeight, elements: out };
      }, { maxElements: MAX_CAPTURE_ELEMENTS, maxDepth: MAX_CAPTURE_DEPTH }), opts);
      const raw = evaluation.status === "ok" ? evaluation.value : null;
      if (!raw) continue;
      if (opts.signal?.aborted) break;
      let screenshotBuffer = null;
      if (opts.includeScreenshots && remaining() > 0) {
        const screenshot = await runWithinCaptureBudget(() => page.screenshot({
              fullPage: false,
              timeout: Math.max(1, Math.min(opts.screenshotTimeoutMs ?? 20000, remaining())),
            }), opts);
        screenshotBuffer = screenshot.status === "ok" ? screenshot.value : null;
      }
      // resolve keys + parent keys in Node (single source of truth for keyOf)
      const keys = responsiveKeysForElements(raw.elements);
      sets.push({
        viewport: vp.name || String(vp.width),
        width: vp.width,
        height: vp.height,
        innerWidth: raw.innerWidth,
        innerHeight: raw.innerHeight,
        elements: raw.elements.map((el, i) => ({
          domPath: el.domPath,
          key: keys[i],
          tag: el.tag,
          cls: el.cls,
          display: el.display,
          margin: el.margin,
          padding: el.padding,
          fontSize: el.fontSize,
          lineHeight: el.lineHeight,
          minHeight: el.minHeight,
          rect: el.rect,
          text: el.text,
          id: el.id,
          testid: el.testid,
          role: el.role,
          gridTemplateColumns: el.gridTemplateColumns,
          flexDirection: el.flexDirection,
          columnGap: el.columnGap,
          rowGap: el.rowGap,
          parentKey: el.parentIdx >= 0 && el.parentIdx < keys.length ? keys[el.parentIdx] : null,
        })),
        ...(screenshotBuffer ? { screenshotBuffer } : {}),
      });
    }
  } finally {
    if (original) await page.setViewportSize({ width: original.width, height: original.height }).catch(() => {});
  }
  return sets;
}

// ---------- pipeline evidence: primary dom.json + rich responsive.json captures ----------

// loadResponsiveEvidence(artifactsDir, pageId) → { sets, source }.
// The base (widest) set is built from dom.json (captured at the policy's primary
// viewport); the narrower sets come from pages/<pageId>/responsive.json captures.
// The primary (widest) set comes from dom.json. Responsive captures include
// full element evidence when available and retain a container-only fallback
// for older artifact sets.
export function loadResponsiveEvidence(artifactsDir, pageId, opts = {}) {
  const primary = opts.primaryViewport || DEFAULT_POLICY.viewports.find((v) => v.primary) || DEFAULT_POLICY.viewports[0];
  const source = {
    domJson: null,
    responsive: null,
    primaryViewport: { name: primary.name, width: primary.width, height: primary.height },
    limitation: null,
  };
  let dom = null;
  try { dom = JSON.parse(fs.readFileSync(path.join(artifactsDir, "pages", pageId, "dom.json"), "utf8")); } catch {}
  source.domJson = !!dom && Array.isArray(dom.elements);
  const sets = [];
  if (source.domJson) {
    const els = dom.elements;
    const keys = responsiveKeysForElements(els);
    sets.push({
      viewport: primary.name || "desktop",
      width: primary.width,
      height: primary.height,
      primary: true,
      elements: els.filter(Boolean).map((e, i) => ({
        key: keys[i],
        domPath: e.domPath || null,
        tag: e.tag || "*",
        cls: e.cls || "",
        display: (e.layout && e.layout.display) || "block",
        rect: e.rect || null,
        minHeight: (e.layout && e.layout.minHeight) || null,
        text: e.text || "",
        margin: e.style?.margin || null,
        padding: e.style?.padding || null,
        fontSize: e.style?.fontSize || null,
        lineHeight: e.style?.lineHeight || null,
        id: e.id || null,
        testid: null, // dom.json does not capture data-testid
        role: e.role || null,
        gridTemplateColumns: (e.layout && e.layout.gridTemplateColumns) || null,
        flexDirection: (e.layout && e.layout.flexDirection) || null,
        columnGap: (e.layout && e.layout.columnGap) || null,
        rowGap: (e.layout && e.layout.rowGap) || null,
        parentKey: Number.isInteger(e.parent) && e.parent >= 0 && e.parent < keys.length ? keys[e.parent] : null,
      })),
    });
  }
  let responsive = null;
  try { responsive = JSON.parse(fs.readFileSync(path.join(artifactsDir, "pages", pageId, "responsive.json"), "utf8")); } catch {}
  if (responsive && Array.isArray(responsive.captures)) {
    source.responsive = responsive.captures.map((c) => ({
      viewport: c.viewport,
      width: c.width,
      elements: Array.isArray(c.elements) ? c.elements.length : null,
      containers: (c.geometry?.containers || []).length,
    }));
    for (const cap of responsive.captures) {
      if (Array.isArray(cap.elements)) {
        const elements = cap.elements.filter((element) => element && typeof element === "object");
        const keys = responsiveKeysForElements(elements);
        sets.push({
          viewport: cap.viewport || String(cap.width),
          width: cap.width,
          height: cap.height,
          elements: elements.map((element, index) => ({ ...element, key: keys[index] })),
        });
        continue;
      }
      if (!cap.geometry || !Array.isArray(cap.geometry.containers)) continue;
      sets.push({
        viewport: cap.viewport || String(cap.width),
        width: cap.width,
        height: cap.height,
        elements: cap.geometry.containers.map((c) => ({
          // no tag in the responsive capture — matched via the class token set
          key: keyOf("*", c.cls),
          tag: "*",
          cls: c.cls || "",
          display: c.display || "block",
          rect: { x: null, y: null, w: c.w, h: c.h },
          text: "",
          id: null,
          testid: null,
          role: null,
          gridTemplateColumns: c.gridCols || null,
          flexDirection: c.flexDirection || null,
          minHeight: null,
          parentKey: null,
        })),
      });
    }
    if (responsive.captures.some((capture) => !Array.isArray(capture.elements))) {
      source.limitation = "one or more responsive captures use legacy container-only evidence; child reorder and collapsed navigation may remain unverified";
    }
  }
  return { sets, source };
}

// buildDomIndex(artifactsDir, pageId) → Map<key, { i, root } | null>.
// null marks an ambiguous key (several dom.json elements share it) — no .cx-N
// selector may be derived for it. root = the element is a direct body child
// (its base CSS comes from layout.css "body > .cx-N", so media rules must use
// the same selector shape to win the cascade).
export function buildDomIndex(artifactsDir, pageId) {
  const map = new Map();
  let dom = null;
  try { dom = JSON.parse(fs.readFileSync(path.join(artifactsDir, "pages", pageId, "dom.json"), "utf8")); } catch { return map; }
  const elements = (dom.elements || []).filter((element) => element && typeof element === "object");
  const keys = responsiveKeysForElements(elements);
  for (let index = 0; index < elements.length; index++) {
    const e = elements[index];
    if (!e || typeof e.i !== "number") continue;
    const key = keys[index];
    if (map.has(key)) map.set(key, null); // ambiguous — first-class selectors only
    else map.set(key, { i: e.i, root: e.parent === null || e.parent === undefined });
  }
  return map;
}

// selectorFor(key, baseEl, domIndex) → clone CSS selector for an element, or
// null. Precise .cx-N when the key resolves in dom.json; falls back to the
// first captured class token (renderNode keeps exactly that token,
// src/reconstruction/generation/project-generator.js:58).
export function selectorFor(key, baseEl, domIndex) {
  const hit = domIndex instanceof Map ? domIndex.get(key) : undefined;
  if (hit && typeof hit === "object") return ".cx-" + hit.i;
  const first = classTokens(baseEl?.cls)[0];
  return first ? "." + first : null;
}

// ---------- breakpoint derivation (pure) ----------

// breakpointBetween(changedWidths, baseWidths): the widest observed viewport
// where the CHANGED state holds and the next wider observation of the base
// state bracket the true breakpoint; its midpoint (floored) is the media-query
// boundary. Never returns a value at or beyond an observed width, and never
// invents a width that was not observed on either side.
export function breakpointBetween(changedWidths, baseWidths) {
  const changed = (changedWidths || []).filter((w) => Number.isFinite(w));
  const bases = (baseWidths || []).filter((w) => Number.isFinite(w));
  if (!changed.length) return null;
  const widestChanged = Math.max(...changed);
  const above = bases.filter((w) => w > widestChanged);
  if (!above.length) return null; // no wider base observation — cannot place a breakpoint
  const next = Math.min(...above);
  return { maxWidth: Math.floor((widestChanged + next) / 2), between: [widestChanged, next] };
}

// ---------- inference core (pure over per-viewport element sets) ----------

const SIDEBAR_TOKENS = ["sidebar", "sidepanel", "aside", "appsidebar"];
const NAVMENU_TOKENS = ["nav", "menu", "navbar", "navigation", "drawer", "links"];
const TRIGGER_TOKENS = ["toggle", "hamburger", "burger", "bars", "navtoggle", "menutoggle"];

const elTokens = (el) => classTokens(String(el?.cls || "")).map((t) => t.toLowerCase());
const isSidebarEl = (el) =>
  !!el && (el.tag === "aside" || el.role === "complementary" || elTokens(el).some((t) => SIDEBAR_TOKENS.includes(t)));
const isNavMenuEl = (el) =>
  !!el && (el.tag === "nav" || el.role === "navigation" || elTokens(el).some((t) => NAVMENU_TOKENS.includes(t)));

const sameSeq = (a, b) => a.length === b.length && a.every((k, i) => k === b[i]);

function parsePixelShorthand(value) {
  const parts = String(value || "").trim().split(/\s+/);
  if (!parts.length || parts.length > 4) return null;
  const values = parts.map((part) => {
    const match = part.match(/^(-?\d+(?:\.\d+)?)px$/i);
    return match ? Number(match[1]) : null;
  });
  if (values.some((part) => part === null)) return null;
  if (values.length === 1) return { top: values[0], right: values[0], bottom: values[0], left: values[0] };
  if (values.length === 2) return { top: values[0], right: values[1], bottom: values[0], left: values[1] };
  if (values.length === 3) return { top: values[0], right: values[1], bottom: values[2], left: values[1] };
  return { top: values[0], right: values[1], bottom: values[2], left: values[3] };
}

function parsePixelLength(value) {
  if (value == null || value === "" || value === "normal") return 0;
  const match = String(value).trim().match(/^(-?\d+(?:\.\d+)?)px$/i);
  return match ? Number(match[1]) : null;
}

function safeResponsiveStyleValue(field, value) {
  const normalized = String(value || "").trim();
  if (!normalized || normalized.length > 96) return false;
  if (field === "padding") {
    const parsed = parsePixelShorthand(normalized);
    return !!parsed && Object.values(parsed).every((part) => part >= 0);
  }
  if (field === "margin") return !!parsePixelShorthand(normalized);
  return /^\d+(?:\.\d+)?px$/i.test(normalized);
}

function pixelGridTracks(value) {
  const tracks = String(value || "").trim().split(/\s+/);
  if (!tracks.length || tracks.some((track) => !/^\d+(?:\.\d+)?px$/i.test(track))) return null;
  return tracks.map((track) => Number.parseFloat(track));
}

function rectOverlapsAxis(a, b, horizontal) {
  if (horizontal) return a.y < b.y + b.h && a.y + a.h > b.y;
  return a.x < b.x + b.w && a.x + a.w > b.x;
}

// inferResponsiveRules(perViewportElementSets, opts) — the ask's core entry point.
// sets: [{ viewport, width, height, elements: [{ key|tag+cls, display, rect,
//         parentKey?, text?, testid?, role?, gridTemplateColumns? }] }]
// opts: { domIndexByKey?: Map<key, {i, root}|null> } — maps evidence elements to
//         generated clone selectors (.cx-N); class-token fallback otherwise.
// Returns { observedViewports, breakpoints, rules, mediaQueries, mobileNav,
//           sidebars, unmatched, notes }.
export function inferResponsiveRules(sets, opts = {}) {
  const domIndexByKey = opts.domIndexByKey instanceof Map ? opts.domIndexByKey : new Map();
  const notes = [];
  const unmatched = [];
  const rules = [];
  const sorted = [...(sets || [])]
    .filter((s) => s && Array.isArray(s.elements))
    .sort((a, b) => a.width - b.width);
  const observedViewports = sorted.map((s) => ({ name: s.viewport || String(s.width), width: s.width }));
  const baseIdx = sorted.length - 1;
  const baseSet = sorted[baseIdx];

  if (sorted.length < 2) {
    notes.push(
      sorted.length === 1
        ? "only one viewport has evidence — no media queries emitted (uncertainty preserved)"
        : "no usable per-viewport element sets",
    );
    return { observedViewports, breakpoints: [], rules, mediaQueries: [], mobileNav: null, sidebars: [], unmatched, notes };
  }

  // ---- base-viewport index (exact keys + class token-set fallback) ----
  const baseExact = new Map();
  const baseTokens = new Map();
  const ambiguousExact = new Set();
  for (const el of baseSet.elements) {
    const key = evidenceKey(el);
    if (baseExact.has(key)) ambiguousExact.add(key);
    else baseExact.set(key, el);
    const tk = tokenSetKey(el.cls);
    if (!baseTokens.has(tk)) baseTokens.set(tk, new Map());
    const m = baseTokens.get(tk);
    if (!m.has(key)) m.set(key, el);
  }

  // match a narrow-set element to its base-viewport element
  const matchBase = (el) => {
    const key = evidenceKey(el);
    if (normTag(el.tag) !== "*") {
      if (ambiguousExact.has(key)) return { key, el: null, why: "ambiguous in base viewport" };
      const hit = baseExact.get(key);
      return hit ? { key, el: hit } : { key, el: null, why: "no base-viewport match" };
    }
    // tag-less entries (responsive.json containers) match by class token set
    const cands = baseTokens.get(tokenSetKey(el.cls));
    if (!cands || cands.size !== 1) {
      return { key, el: null, why: cands && cands.size > 1 ? "ambiguous token set" : "no base-viewport match" };
    }
    const [k, e] = [...cands.entries()][0];
    return { key: k, el: e };
  };

  // ---- cross-viewport observations: baseKey → { base, perSet: Map<setIdx, el> } ----
  const obs = new Map();
  for (let si = 0; si < baseIdx; si++) {
    const set = sorted[si];
    const counts = new Map();
    for (const el of set.elements) {
      const k = evidenceKey(el);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    for (const el of set.elements) {
      const k = evidenceKey(el);
      if ((counts.get(k) || 0) > 1) {
        if (!unmatched.some((u) => u.key === k)) unmatched.push({ key: k, viewport: set.viewport, why: "ambiguous within this viewport" });
        continue;
      }
      const m = matchBase(el);
      if (!m.el) {
        if (!unmatched.some((u) => u.key === k)) unmatched.push({ key: k, viewport: set.viewport, why: m.why });
        continue;
      }
      if (!obs.has(m.key)) obs.set(m.key, { base: m.el, perSet: new Map() });
      obs.get(m.key).perSet.set(si, el);
    }
  }

  let ruleId = 0;
  const mkRule = (kind, bp, key, baseEl, props, observedAt, baseAt) => {
    const selector = selectorFor(key, baseEl, domIndexByKey);
    const propsText = Object.entries(props).map(([p, v]) => `${p}: ${v}`).join("; ");
    return {
      id: "r" + ++ruleId,
      kind,
      band: bp.maxWidth,
      between: bp.between,
      key,
      selector,
      props,
      propsText,
      evidence: { observedAt, baseAt },
    };
  };
  const addRule = (...args) => {
    const rule = mkRule(...args);
    if (!rule.selector) {
      unmatched.push({ key: rule.key, why: "no stable generated element selector" });
      return false;
    }
    rules.push(rule);
    return true;
  };

  // Computed styles resolve an authored flex margin:auto to the measured
  // leftover space in pixels. Re-emitting that number as a fixed margin breaks
  // the flex line (and often pushes following items outside the viewport).
  // Recover auto only when three or more viewport captures show that the
  // computed margin changes with available space and the measured sibling gap
  // is fully accounted for by that margin plus the neighbor margin and flex
  // gap. Fixed margins and incomplete/ambiguous captures remain untouched.
  for (const [key, observation] of obs) {
    if (!observation.base.parentKey) continue;
    const samples = [{ set: baseSet, element: observation.base }];
    for (const [si, element] of observation.perSet) samples.push({ set: sorted[si], element });
    samples.sort((a, b) => a.set.width - b.set.width);
    if (samples.length !== sorted.length || samples.length < 3) continue;

    const baseParentMatches = baseSet.elements.filter((element) =>
      evidenceKey(element) === observation.base.parentKey
    );
    if (baseParentMatches.length !== 1) continue;
    const baseParent = baseParentMatches[0];
    if (!String(baseParent.display || "").toLowerCase().includes("flex")) continue;
    const direction = String(baseParent.flexDirection || "row").toLowerCase();
    const horizontal = direction.startsWith("row");
    const sides = horizontal ? ["right", "left"] : ["bottom", "top"];

    for (const side of sides) {
      const measurements = [];
      let complete = true;
      for (const { set, element } of samples) {
        if (
          element.display === "none" ||
          !element.rect ||
          !Number.isFinite(element.rect.x) ||
          !Number.isFinite(element.rect.y) ||
          !Number.isFinite(element.rect.w) ||
          !Number.isFinite(element.rect.h)
        ) {
          complete = false;
          break;
        }
        const margins = parsePixelShorthand(element.margin);
        if (!margins) { complete = false; break; }
        const parentMatches = set.elements.filter((candidate) =>
          evidenceKey(candidate) === element.parentKey
        );
        if (parentMatches.length !== 1) { complete = false; break; }
        const parent = parentMatches[0];
        if (!String(parent.display || "").toLowerCase().includes("flex")) { complete = false; break; }
        const currentDirection = String(parent.flexDirection || "row").toLowerCase();
        if (currentDirection.startsWith("row") !== horizontal) { complete = false; break; }
        const parentRect = parent.rect;
        const parentSize = horizontal ? Number(parentRect?.w) : Number(parentRect?.h);
        if (!(parentSize > 0)) { complete = false; break; }
        const gap = parsePixelLength(horizontal
          ? (parent.columnGap ?? parent.gap)
          : (parent.rowGap ?? parent.gap));
        if (gap === null) { complete = false; break; }

        const siblings = set.elements.filter((candidate) =>
          candidate !== element &&
          candidate.parentKey === element.parentKey &&
          candidate.display !== "none" &&
          candidate.rect &&
          Number.isFinite(candidate.rect.x) &&
          Number.isFinite(candidate.rect.y) &&
          Number.isFinite(candidate.rect.w) &&
          Number.isFinite(candidate.rect.h) &&
          rectOverlapsAxis(element.rect, candidate.rect, horizontal)
        );
        const before = side === "left" || side === "top";
        const start = horizontal ? element.rect.x : element.rect.y;
        const size = horizontal ? element.rect.w : element.rect.h;
        const neighbor = siblings
          .map((candidate) => {
            const candidateStart = horizontal ? candidate.rect.x : candidate.rect.y;
            const candidateSize = horizontal ? candidate.rect.w : candidate.rect.h;
            const edgeDistance = before
              ? start - (candidateStart + candidateSize)
              : candidateStart - (start + size);
            return { candidate, edgeDistance };
          })
          .filter(({ edgeDistance }) => edgeDistance >= -2)
          .sort((a, b) => a.edgeDistance - b.edgeDistance)[0]?.candidate;
        if (!neighbor) { complete = false; break; }
        const neighborMargins = parsePixelShorthand(neighbor.margin);
        if (!neighborMargins) { complete = false; break; }
        const measuredGap = before
          ? start - ((horizontal ? neighbor.rect.x + neighbor.rect.w : neighbor.rect.y + neighbor.rect.h))
          : (horizontal ? neighbor.rect.x : neighbor.rect.y) - (start + size);
        const ownMargin = margins[side];
        const neighborMargin = before
          ? neighborMargins[horizontal ? "right" : "bottom"]
          : neighborMargins[horizontal ? "left" : "top"];
        if (
          !Number.isFinite(ownMargin) ||
          ownMargin <= 0 ||
          Math.abs(measuredGap - ownMargin - neighborMargin - gap) > 2.5
        ) {
          complete = false;
          break;
        }
        measurements.push({
          width: set.width,
          margin: ownMargin,
          parentSize,
          measuredGap,
        });
      }
      if (!complete || measurements.length !== samples.length) continue;

      const baseMeasurement = measurements.find((measurement) => measurement.width === baseSet.width);
      if (!baseMeasurement || baseMeasurement.margin < Math.max(24, baseMeasurement.parentSize * 0.1)) continue;
      const orderedMargins = measurements.map((measurement) => measurement.margin);
      const marginSpread = Math.max(...orderedMargins) - Math.min(...orderedMargins);
      if (marginSpread < Math.max(16, baseMeasurement.parentSize * 0.02)) continue;
      if (measurements.some((measurement, index) =>
        index > 0 && measurements[index - 1].margin > measurement.margin + 2
      )) continue;

      const selector = selectorFor(key, observation.base, domIndexByKey);
      if (!selector) {
        unmatched.push({ key, why: "no stable generated selector for measured flex auto margin" });
        continue;
      }
      const property = `margin-${side}`;
      const props = { [property]: "auto" };
      rules.push({
        id: "r" + ++ruleId,
        kind: "flex-auto-margin",
        band: null,
        between: null,
        key,
        selector,
        props,
        propsText: `${property}: auto`,
        evidence: {
          observedAt: measurements.map((measurement) => measurement.width),
          computedMargins: orderedMargins,
          measuredSiblingGaps: measurements.map((measurement) => measurement.measuredGap),
          parentSizes: measurements.map((measurement) => measurement.parentSize),
        },
      });
      break; // one resolved auto side per element
    }
  }

  // A stable computed min-height / viewport-height ratio across captures is
  // direct evidence for a viewport-relative source constraint (for example,
  // 648px at 900px high and 737.28px at 1024px high both imply 72vh). Emit it
  // outside media queries so text can grow naturally while the measured floor
  // still scales with the viewport height.
  for (const [key, observation] of obs) {
    const samples = [{
      viewport: baseSet.viewport,
      width: baseSet.width,
      height: baseSet.height,
      minHeight: observation.base.minHeight,
    }];
    for (const [si, element] of observation.perSet) {
      samples.push({
        viewport: sorted[si].viewport,
        width: sorted[si].width,
        height: sorted[si].height,
        minHeight: element.minHeight,
      });
    }
    if (samples.length !== sorted.length || new Set(samples.map((sample) => sample.height)).size < 2) continue;
    const ratios = samples.map((sample) => {
      const match = String(sample.minHeight || "").trim().match(/^(\d+(?:\.\d+)?)px$/);
      return match && Number.isFinite(sample.height) && sample.height > 0
        ? Number(match[1]) / sample.height
        : null;
    });
    if (ratios.some((ratio) => ratio === null || ratio <= 0)) continue;
    const spread = Math.max(...ratios) - Math.min(...ratios);
    if (spread > 0.015) continue;
    const meanRatio = ratios.reduce((sum, ratio) => sum + ratio, 0) / ratios.length;
    const selector = selectorFor(key, observation.base, domIndexByKey);
    if (!selector) {
      unmatched.push({ key, why: "no stable generated element selector for viewport min-height" });
      continue;
    }
    const vh = Number((meanRatio * 100).toFixed(2)).toString();
    const props = { height: "auto", "min-height": `${vh}vh` };
    rules.push({
      id: "r" + ++ruleId,
      kind: "viewport-min-height",
      band: null,
      between: null,
      key,
      selector,
      props,
      propsText: Object.entries(props).map(([property, value]) => `${property}: ${value}`).join("; "),
      evidence: {
        observedAt: samples.map((sample) => sample.width),
        viewportHeights: samples.map((sample) => sample.height),
        minHeightRatios: ratios,
      },
    });
  }

  // Preserve responsive computed padding and type metrics when the values are
  // captured at every viewport. This is intentionally limited to normalized
  // pixel values from browser-computed styles; missing, ambiguous, or
  // non-pixel evidence does not produce a guessed override.
  const responsiveStyleFields = [
    { field: "padding", property: "padding" },
    { field: "fontSize", property: "font-size" },
    { field: "lineHeight", property: "line-height" },
    { field: "margin", side: "top", property: "margin-top" },
    { field: "margin", side: "right", property: "margin-right" },
    { field: "margin", side: "bottom", property: "margin-bottom" },
    { field: "margin", side: "left", property: "margin-left" },
  ];
  for (const [key, observation] of obs) {
    for (const { field, side, property } of responsiveStyleFields) {
      const readValue = (element) => {
        if (!side) return element[field];
        const margin = parsePixelShorthand(element.margin);
        return margin ? `${margin[side]}px` : null;
      };
      const samples = [{ width: baseSet.width, value: readValue(observation.base) }];
      for (const [si, element] of observation.perSet) {
        samples.push({ width: sorted[si].width, value: readValue(element) });
      }
      if (samples.length !== sorted.length) continue;
      if (side) {
        if (samples.some((sample) =>
          !sample.value || !/^-?\d+(?:\.\d+)?px$/i.test(sample.value)
        )) continue;
      } else if (samples.some((sample) => !safeResponsiveStyleValue(field, sample.value))) continue;

      const changedValues = new Map();
      for (const sample of samples) {
        if (sample.width >= baseSet.width || sample.value === observation.base[field]) continue;
        if (!changedValues.has(sample.value)) changedValues.set(sample.value, []);
        changedValues.get(sample.value).push(sample.width);
      }
      for (const [value, changedWidths] of changedValues) {
        if (rules.some((rule) =>
          rule.kind === "flex-auto-margin" &&
          rule.key === key &&
          Object.prototype.hasOwnProperty.call(rule.props, property)
        )) continue;
        const widestChanged = Math.max(...changedWidths);
        const widerDifferentWidths = samples
          .filter((sample) => sample.width > widestChanged && sample.value !== value)
          .map((sample) => sample.width);
        const breakpoint = breakpointBetween(changedWidths, widerDifferentWidths);
        if (!breakpoint) continue;
        addRule(
          "responsive-style",
          breakpoint,
          key,
          observation.base,
          { [property]: value },
          changedWidths,
          widerDifferentWidths,
        );
      }
    }
  }

  // Content-heavy flex/grid containers can grow at narrower widths when their
  // children wrap. If the captured height increases monotonically as width
  // narrows, remove the desktop height constraint at the measured breakpoint
  // so the clone follows that observed natural flow.
  for (const [key, observation] of obs) {
    const baseHeight = Number(observation.base.rect?.h);
    const baseDisplay = String(observation.base.display || "").toLowerCase();
    if (!(baseHeight > 0) || !["flex", "grid"].includes(baseDisplay)) continue;
    const points = [...observation.perSet.entries()]
      .map(([si, element]) => ({
        width: sorted[si].width,
        display: String(element.display || "").toLowerCase(),
        height: Number(element.rect?.h),
      }))
      .filter((point) =>
        point.width < baseSet.width &&
        point.display !== "none" &&
        Number.isFinite(point.height) &&
        point.height > 0
      )
      .sort((a, b) => a.width - b.width);
    if (!points.length) continue;
    const allPoints = [...points, { width: baseSet.width, display: baseDisplay, height: baseHeight }]
      .sort((a, b) => a.width - b.width);
    const growsTowardNarrow = allPoints.every((point, index) =>
      index === 0 || allPoints[index - 1].height + NATURAL_HEIGHT_DELTA >= point.height
    );
    if (!growsTowardNarrow) continue;
    const changedWidths = points
      .filter((point) => point.height > baseHeight + NATURAL_HEIGHT_DELTA)
      .map((point) => point.width);
    if (!changedWidths.length) continue;
    const stableWidths = points
      .filter((point) => Math.abs(point.height - baseHeight) <= NATURAL_HEIGHT_DELTA)
      .map((point) => point.width);
    const breakpoint = breakpointBetween(changedWidths, [...stableWidths, baseSet.width]);
    if (!breakpoint) continue;
    addRule(
      "natural-height",
      breakpoint,
      key,
      observation.base,
      { height: "auto" },
      changedWidths,
      [...stableWidths, baseSet.width],
    );
  }

  // ---- 1) display flips (hide/show) ----
  for (const [key, o] of obs) {
    const bDisp = o.base.display || "block";
    const entries = [...o.perSet.entries()];
    const hiddenAt = entries.filter(([, e]) => e.display === "none").map(([si]) => sorted[si].width);
    const shownEntries = entries.filter(([, e]) => e.display && e.display !== "none");
    const shownAt = shownEntries.map(([si]) => sorted[si].width);
    if (bDisp !== "none" && hiddenAt.length) {
      const bp = breakpointBetween(hiddenAt, [...shownAt, baseSet.width]);
      if (!bp) {
        notes.push(`display change of "${key}" holds at every observed width — no wider base observation to bracket a breakpoint; skipped`);
        continue;
      }
      addRule("display-flip", bp, key, o.base, { display: "none" }, hiddenAt, [...shownAt, baseSet.width]);
    } else if (bDisp === "none" && shownAt.length) {
      const bp = breakpointBetween(shownAt, hiddenAt);
      if (!bp) continue;
      // hidden at the base capture ⇒ almost certainly absent from dom.json ⇒ the
      // clone does not contain the element; only emit when a .cx-N selector exists
      const hit = domIndexByKey.get(key);
      if (!hit || typeof hit !== "object") {
        unmatched.push({ key, why: "shown only at narrower viewports but hidden at the base capture — element is not in the clone DOM; recorded, no rule emitted" });
        continue;
      }
      addRule("display-flip-reverse", bp, key, o.base, { display: shownEntries[0][1].display || "block" }, shownAt, hiddenAt);
    }
  }

  // ---- 2) discrete width changes (step function: widest → narrowest) ----
  for (const [key, o] of obs) {
    const bw = o.base.rect && Number.isFinite(o.base.rect.w) ? o.base.rect.w : null;
    if (!bw || bw < 8) continue;
    const pts = [...o.perSet.entries()]
      .filter(([, e]) => e.display !== "none" && e.rect && Number.isFinite(e.rect.w) && e.rect.w > 0)
      .map(([si, e]) => ({ si, vw: sorted[si].width, w: e.rect.w }))
      .sort((a, b) => b.vw - a.vw); // widest observed first
    const narrowerPts = pts.filter((point) => point.vw < baseSet.width);
    const baseX = Number.isFinite(o.base.rect.x) ? o.base.rect.x : null;
    const baseRight = baseX === null ? null : baseSet.width - baseX - bw;
    const centerTolerance = Math.max(8, baseSet.width * 0.02);
    const centeredAtBase = baseX !== null &&
      baseX >= 16 &&
      baseRight >= 16 &&
      Math.abs(baseX - baseRight) <= centerTolerance;
    const narrowerSetCount = [...o.perSet.keys()]
      .filter((setIndex) => sorted[setIndex]?.width < baseSet.width).length;
    const fillsNarrowViewports = narrowerPts.length > 0 &&
      narrowerPts.length === narrowerSetCount &&
      narrowerPts.every((point) => {
        const element = o.perSet.get(point.si);
        const x = Number.isFinite(element?.rect?.x) ? element.rect.x : null;
        return x !== null &&
          Math.abs(point.w - point.vw) <= Math.max(8, point.vw * 0.02) &&
          Math.abs(x) <= Math.max(4, point.vw * 0.01);
      });
    const parentDisplay = o.base.parentKey
      ? String(baseExact.get(o.base.parentKey)?.display || "").toLowerCase()
      : "";
    const centeredFluidContainer = centeredAtBase &&
      fillsNarrowViewports &&
      !parentDisplay.includes("flex") &&
      !parentDisplay.includes("grid");
    if (centeredFluidContainer) {
      const breakpoint = breakpointBetween(narrowerPts.map((point) => point.vw), [baseSet.width]);
      if (breakpoint) {
        addRule(
          "centered-fluid-container",
          breakpoint,
          key,
          o.base,
          {
            width: "auto",
            "max-width": bw + "px",
            "margin-left": "auto",
            "margin-right": "auto",
          },
          narrowerPts.map((point) => point.vw),
          [baseSet.width],
        );
      }
      continue;
    }
    const flowParentKey = o.base.parentKey;
    const flowParentBase = flowParentKey ? baseExact.get(flowParentKey) : null;
    const flowParentDisplay = String(flowParentBase?.display || "").toLowerCase();
    if (
      flowParentBase &&
      !ambiguousExact.has(flowParentKey) &&
      !flowParentDisplay.includes("flex") &&
      !flowParentDisplay.includes("grid") &&
      ["block", "flow-root", "list-item"].includes(String(o.base.display || "").toLowerCase())
    ) {
      const flowSamples = [{
        width: baseSet.width,
        child: o.base,
        parent: flowParentBase,
      }];
      let completeFlowEvidence = true;
      for (let si = 0; si < baseIdx; si++) {
        const child = o.perSet.get(si);
        if (!child) { completeFlowEvidence = false; break; }
        const parents = sorted[si].elements.filter((element) =>
          evidenceKey(element) === child.parentKey
        );
        if (parents.length !== 1) { completeFlowEvidence = false; break; }
        flowSamples.push({ width: sorted[si].width, child, parent: parents[0] });
      }
      const fillsParentContent = completeFlowEvidence &&
        flowSamples.length === sorted.length &&
        flowSamples.every(({ child, parent }) => {
          const padding = parsePixelShorthand(parent.padding);
          const childRect = child.rect;
          const parentRect = parent.rect;
          if (
            !padding ||
            child.display === "none" ||
            !childRect ||
            !parentRect ||
            ![childRect.x, childRect.w, parentRect.x, parentRect.w].every(Number.isFinite)
          ) return false;
          const leftInset = childRect.x - parentRect.x;
          const rightInset = parentRect.x + parentRect.w - childRect.x - childRect.w;
          return Math.abs(leftInset - padding.left) <= 2 &&
            Math.abs(rightInset - padding.right) <= 2;
        });
      if (fillsParentContent) {
        const basePadding = parsePixelShorthand(flowParentBase.padding);
        const baseContentWidth = flowParentBase.rect.w - basePadding.left - basePadding.right;
        const changedWidths = flowSamples
          .filter(({ width, child, parent }) => {
            if (width >= baseSet.width) return false;
            const padding = parsePixelShorthand(parent.padding);
            return !!padding &&
              Math.abs((parent.rect.w - padding.left - padding.right) - baseContentWidth) > 2 &&
              Math.abs(child.rect.w - o.base.rect.w) > 2;
          })
          .map((sample) => sample.width);
        const stableWidths = flowSamples
          .filter(({ width, parent }) => {
            if (width >= baseSet.width) return false;
            const padding = parsePixelShorthand(parent.padding);
            return !!padding &&
              Math.abs((parent.rect.w - padding.left - padding.right) - baseContentWidth) <= 2;
          })
          .map((sample) => sample.width);
        const breakpoint = breakpointBetween(changedWidths, [...stableWidths, baseSet.width]);
        if (breakpoint) {
          addRule(
            "flow-content-width",
            breakpoint,
            key,
            o.base,
            { width: "auto" },
            changedWidths,
            [...stableWidths, baseSet.width],
          );
          continue;
        }
      }
    }
    const gridParentKey = o.base.parentKey;
    const gridParentBase = gridParentKey ? baseExact.get(gridParentKey) : null;
    if (
      gridParentBase &&
      String(gridParentBase.display || "").toLowerCase().includes("grid") &&
      !ambiguousExact.has(gridParentKey)
    ) {
      const gridSamples = [{ width: baseSet.width, child: o.base, parent: gridParentBase }];
      let completeGridEvidence = true;
      for (let si = 0; si < baseIdx; si++) {
        const child = o.perSet.get(si);
        if (!child) { completeGridEvidence = false; break; }
        const parents = sorted[si].elements.filter((element) =>
          evidenceKey(element) === child.parentKey
        );
        if (parents.length !== 1) { completeGridEvidence = false; break; }
        gridSamples.push({ width: sorted[si].width, child, parent: parents[0] });
      }
      const fillsObservedTrack = completeGridEvidence &&
        gridSamples.length === sorted.length &&
        gridSamples.every(({ child, parent }) => {
          const tracks = pixelGridTracks(parent.gridTemplateColumns);
          return child.display !== "none" &&
            String(parent.display || "").toLowerCase().includes("grid") &&
            Number.isFinite(child.rect?.w) &&
            tracks?.some((track) => Math.abs(track - child.rect.w) <= 2);
        });
      if (fillsObservedTrack) {
        const baseColumns = gridParentBase.gridTemplateColumns;
        const changedColumns = new Map();
        for (const sample of gridSamples) {
          const columns = sample.parent.gridTemplateColumns;
          if (
            sample.width >= baseSet.width ||
            !columns ||
            columns === baseColumns
          ) continue;
          if (!changedColumns.has(columns)) changedColumns.set(columns, []);
          changedColumns.get(columns).push(sample.width);
        }
        let emittedTrackWidth = false;
        for (const [columns, changedWidths] of changedColumns) {
          const widestChanged = Math.max(...changedWidths);
          const widerDifferentWidths = gridSamples
            .filter((sample) =>
              sample.width > widestChanged &&
              sample.parent.gridTemplateColumns !== columns
            )
            .map((sample) => sample.width);
          const breakpoint = breakpointBetween(changedWidths, widerDifferentWidths);
          if (!breakpoint) continue;
          emittedTrackWidth = addRule(
            "grid-track-fluid-width",
            breakpoint,
            key,
            o.base,
            { width: "100%" },
            changedWidths,
            widerDifferentWidths,
          ) || emittedTrackWidth;
        }
        if (emittedTrackWidth) continue;
      }
    }
    const tracksViewport = narrowerPts.length > 0 &&
      narrowerPts.some((point) => Math.abs(point.w - bw) > WIDTH_MIN_DELTA) &&
      narrowerPts.every((point) => {
        const viewportRatio = point.vw / baseSet.width;
        const elementRatio = point.w / bw;
        return viewportRatio > 0 &&
          Math.abs(elementRatio / viewportRatio - 1) < WIDTH_DEVIATION;
      });
    if (tracksViewport) {
      const breakpoint = breakpointBetween(
        narrowerPts.map((point) => point.vw),
        [baseSet.width]
      );
      if (breakpoint) {
        // Normal-flow boxes already fill the available content width with
        // width:auto, which also accounts for captured margins. A blanket
        // width:100% overflows when a block child has a left/right margin.
        // Keep an explicit full width for replaced elements and flex/grid
        // items, where auto width may resolve to intrinsic or content size.
        const fluidWidth = REPLACED_WIDTH_TAGS.has(normTag(o.base.tag)) ||
          parentDisplay.includes("flex") ||
          parentDisplay.includes("grid")
          ? "100%"
          : "auto";
        addRule(
          "fluid-width",
          breakpoint,
          key,
          o.base,
          { width: fluidWidth },
          narrowerPts.map((point) => point.vw),
          [baseSet.width]
        );
      }
    }
    let last = bw;
    for (const p of pts) {
      const vwRatio = p.vw / baseSet.width;
      const elRatio = p.w / bw;
      const dev = vwRatio > 0 ? Math.abs(elRatio / vwRatio - 1) : 0;
      if (dev >= WIDTH_DEVIATION && Math.abs(p.w - last) > WIDTH_MIN_DELTA) {
        const widerObserved = [...o.perSet.entries()].filter(([si]) => sorted[si].width > p.vw).map(([si]) => sorted[si].width);
        const bp = breakpointBetween([p.vw], [...widerObserved, baseSet.width]);
        if (bp) addRule("width", bp, key, o.base, { width: p.w + "px" }, [p.vw], [...widerObserved, baseSet.width]);
        last = p.w; // step baseline for the next narrower width
      }
    }
  }

  // ---- 3) grid template changes ----
  for (const [key, o] of obs) {
    const baseCols = o.base.gridTemplateColumns;
    if (!baseCols || baseCols === "none") continue;
    const emittedColumns = new Set();
    for (const [si, e] of o.perSet) {
      if (e.display === "none") continue;
      const cols = e.gridTemplateColumns;
      if (!cols || cols === baseCols || emittedColumns.has(cols)) continue;
      emittedColumns.add(cols);
      const changedWidths = [...o.perSet.entries()]
        .filter(([, candidate]) => candidate.display !== "none" && candidate.gridTemplateColumns === cols)
        .map(([index]) => sorted[index].width)
        .filter((width) => width < baseSet.width);
      const widestChanged = Math.max(...changedWidths);
      const widerDifferent = [...o.perSet.entries()]
        .filter(([index, candidate]) =>
          sorted[index].width > widestChanged &&
          candidate.display !== "none" &&
          candidate.gridTemplateColumns !== cols
        )
        .map(([index]) => sorted[index].width);
      const breakpoint = breakpointBetween(changedWidths, [...widerDifferent, baseSet.width]);
      if (breakpoint) {
        addRule(
          "grid-change",
          breakpoint,
          key,
          o.base,
          { "grid-template-columns": cols },
          changedWidths,
          [...widerDifferent, baseSet.width],
        );
      }
    }
  }

  // ---- 4) reorder: visual child-order change inside a container ----
  for (const [ckey, co] of obs) {
    if (co.base.display === "none") continue;
    // per-set child sequences (only matched children of this container)
    const seqs = new Map();
    for (let si = 0; si <= baseIdx; si++) {
      const containerEl = si === baseIdx ? co.base : co.perSet.get(si);
      if (!containerEl || containerEl.display === "none") continue;
      const kids = [];
      for (const el of sorted[si].elements) {
        if (el.parentKey !== ckey) continue;
        // hidden children have no meaningful position (0×0 rect) — their
        // hide/show is owned by display-flip rules, never by order rules
        if (el.display === "none") continue;
        const k = evidenceKey(el);
        const childObs = obs.get(k);
        if (!childObs || childObs.base.parentKey !== ckey) continue;
        kids.push({ k, el });
      }
      if (kids.length < 2) continue;
      const xs = kids.map((x) => x.el.rect?.x).filter(Number.isFinite);
      const ys = kids.map((x) => x.el.rect?.y).filter(Number.isFinite);
      if (xs.length !== kids.length || ys.length !== kids.length) continue; // geometry missing (responsive.json path)
      const horizontal = Math.max(...ys) - Math.min(...ys) <= 8;
      kids.sort((a, b) => (horizontal ? a.el.rect.x - b.el.rect.x : a.el.rect.y - b.el.rect.y));
      seqs.set(si, kids.map((x) => x.k));
    }
    const baseSeq = seqs.get(baseIdx);
    if (!baseSeq) continue;
    const baseKeySet = [...baseSeq].sort().join("|");
    const changedAt = [];
    const baseAt = [baseSet.width];
    let narrowEntry = null;
    for (const [si, seq] of seqs) {
      if (si === baseIdx) continue;
      if ([...seq].sort().join("|") !== baseKeySet) continue; // different children observed — not comparable
      if (sameSeq(seq, baseSeq)) baseAt.push(sorted[si].width);
      else { changedAt.push(sorted[si].width); if (!narrowEntry) narrowEntry = seq; }
    }
    if (!changedAt.length || !narrowEntry) continue;
    const bp = breakpointBetween(changedAt, baseAt);
    if (!bp) {
      notes.push(`child order change inside "${ckey}" holds at every observed width — no breakpoint bracket; skipped`);
      continue;
    }
    // emit an explicit total order for every child (order only affects flex/grid
    // items — the base components.css keeps the container's captured display)
    for (let idx = 0; idx < narrowEntry.length; idx++) {
      const childObs = obs.get(narrowEntry[idx]);
      addRule("reorder", bp, narrowEntry[idx], childObs.base, { order: idx }, changedAt, baseAt);
    }
  }

  // ---- 5) mobile-specific behaviors: hidden sidebars + collapsed navigation ----
  const sidebars = [];
  for (const r of rules) {
    if (r.kind !== "display-flip") continue;
    const el = obs.get(r.key)?.base;
    if (!el || !isSidebarEl(el)) continue;
    const hasSidebarControl = [...baseSet.elements].some((e) => String(e.testid || "").startsWith("sidebar-"));
    sidebars.push({
      key: r.key,
      selector: r.selector,
      hiddenBelow: r.band,
      between: r.between,
      observedAt: r.evidence.observedAt,
      wiredByRuntime: hasSidebarControl,
      runtimeWiring:
        "the clone runtime's existing app-panel handlers already manage [class*='sidebar'] / .app-sidebar elements " +
        "(src/runtimeTemplate.js:159, 271, 277); a source control marked data-testid='sidebar-*' keeps working on it. " +
        "Width-driven hiding stays in CSS media queries (styles/responsive.css).",
    });
  }

  let mobileNav = null;
  for (const r of rules) {
    if (r.kind !== "display-flip") continue;
    const menuEl = obs.get(r.key)?.base;
    if (!menuEl || !isNavMenuEl(menuEl)) continue;
    // trigger search among base-viewport elements (must exist in the clone)
    let trigger = null;
    for (const el of baseSet.elements) {
      if (el === menuEl || (el.display || "block") === "none") continue;
      const toks = elTokens(el);
      const testid = String(el.testid || "");
      let rank = 0;
      if (testid.startsWith("sidebar-")) rank = 3;
      else if (toks.some((t) => TRIGGER_TOKENS.includes(t))) rank = 2;
      else if (/^(menu|☰|hamburger)/i.test(String(el.text || "").trim()) && ["button", "a"].includes(el.tag)) rank = 1;
      if (rank > (trigger ? trigger.rank : 0)) trigger = { el, rank };
    }
    if (!trigger) {
      notes.push(`nav menu "${r.key}" collapses at ${r.evidence.observedAt.join("/")}px but no toggle control was captured — collapse emitted as CSS-only`);
      continue;
    }
    const tkey = evidenceKey(trigger.el);
    if (ambiguousExact.has(tkey) || !baseExact.has(tkey)) continue;
    const domIdx = (k) => {
      const hit = domIndexByKey.get(k);
      return hit && typeof hit === "object" ? hit.i : null;
    };
    const sourceTestid = String(trigger.el.testid || "");
    mobileNav = {
      kind: "hamburger-collapse",
      band: r.band,
      between: r.between,
      menu: { key: r.key, selector: r.selector, cls: menuEl.cls || "", domIndex: domIdx(r.key) },
      trigger: {
        key: tkey,
        selector: selectorFor(tkey, trigger.el, domIndexByKey),
        cls: trigger.el.cls || "",
        text: trigger.el.text || "",
        testid: sourceTestid || null,
        testidAssigned: sourceTestid.startsWith("sidebar-") ? null : "sidebar-nav-toggle",
        domIndex: domIdx(tkey),
      },
      wiredByRuntime: sourceTestid.startsWith("sidebar-"),
      runtimeWiring:
        "mapped onto the clone runtime's existing sidebar toggle (data-testid='sidebar-*' swaps inline display of " +
        "[class*='app-sidebar'] elements — src/runtimeTemplate.js:276-285). The menu is hidden by INLINE display " +
        "inside its band (runtime/responsive.js) so that toggle can reveal and re-hide it; its CSS display-flip " +
        "rule is therefore excluded from styles/responsive.css.",
      observedAt: r.evidence.observedAt,
    };
    r.runtimeWired = true; // responsiveCss() excludes runtime-wired rules by default
    break;
  }

  // ---- assemble: breakpoints + media queries keyed by derived bands ----
  const breakpoints = [];
  const seenBp = new Set();
  for (const r of rules) {
    if (!Number.isFinite(r.band)) continue;
    if (seenBp.has(r.band)) continue;
    seenBp.add(r.band);
    breakpoints.push({ maxWidth: r.band, between: r.between });
  }
  breakpoints.sort((a, b) => b.maxWidth - a.maxWidth);

  return { observedViewports, breakpoints, rules, mediaQueries: mediaQueriesOf(rules), mobileNav, sidebars, unmatched, notes };
}

// mediaQueriesOf(rules): CSS media-query blocks keyed by band, wider bands
// first so narrower bands override them in the cascade.
export function mediaQueriesOf(rules) {
  const bands = new Map();
  for (const r of rules) {
    if (!r || typeof r.selector !== "string" || !Number.isFinite(r.band)) continue;
    if (!bands.has(r.band)) bands.set(r.band, []);
    bands.get(r.band).push(r);
  }
  const out = [];
  for (const bp of [...bands.keys()].sort((a, b) => b - a)) {
    const bandRules = bands
      .get(bp)
      .slice()
      .sort((a, b) => (a.selector + "|" + a.propsText).localeCompare(b.selector + "|" + b.propsText));
    const css =
      `@media (max-width: ${bp}px) {\n` +
      bandRules.map((r) => `  ${r.selector} { ${r.propsText}; } /* ${r.kind}: observed at ${r.evidence.observedAt.join("px, ")}px */`).join("\n") +
      `\n}`;
    out.push({ maxWidth: bp, rules: bandRules.map((r) => r.id), css });
  }
  return out;
}

// ---------- CSS emission ----------

// responsiveCss(analysis, opts) → the styles/responsive.css text.
// Runtime-wired rules (the collapsed nav menu owned by the runtime's sidebar
// toggle + runtime/responsive.js) are excluded unless opts.includeRuntimeWired.
export function responsiveCss(analysis, opts = {}) {
  const widths = (analysis.observedViewports || []).map((v) => v.width).sort((a, b) => a - b);
  const lines = [
    "/* responsive reconstruction (task 3.4.7) — inferred from captured per-viewport evidence */",
    `/* observed viewport widths: ${widths.join(", ")}px — breakpoints derived between observed widths, never arbitrary */`,
  ];
  const rules = (analysis.rules || []).filter((r) =>
    r && typeof r.selector === "string" && (opts.includeRuntimeWired || !r.runtimeWired)
  );
  if (!rules.length) {
    lines.push("/* no breakpoint evidence to emit — single-viewport captures produce no media queries */");
    return lines.join("\n") + "\n";
  }
  const globalRules = rules.filter((rule) => !Number.isFinite(rule.band));
  if (globalRules.length) {
    lines.push("");
    lines.push("/* viewport-relative constraints — stable across captured viewport heights */");
    for (const rule of globalRules) lines.push(`${rule.selector} { ${rule.propsText}; } /* ${rule.kind} */`);
  }
  const breakpointRules = rules.filter((rule) => Number.isFinite(rule.band));
  if (!breakpointRules.length) {
    lines.push("/* no breakpoint evidence to emit — single-viewport captures produce no media queries */");
    return lines.join("\n") + "\n";
  }
  const mqs = mediaQueriesOf(breakpointRules);
  for (const mq of mqs) {
    const between = (analysis.breakpoints || []).find((b) => b.maxWidth === mq.maxWidth)?.between || [];
    lines.push("");
    lines.push(`/* breakpoint ${between[0]}px ↔ ${between[1]}px — midpoint between observed widths */`);
    lines.push(...mq.css.split("\n"));
  }
  return lines.join("\n") + "\n";
}

// ---------- one-call integration helpers ----------

// buildResponsiveCss(artifactsDir, pageId, opts) — pipeline-facing entry point:
// load the pipeline's per-viewport evidence (dom.json + responsive.json) and
// infer the responsive rules. Returns { analysis, css, source }.
export function buildResponsiveCss(artifactsDir, pageId, opts = {}) {
  const { sets, source } = loadResponsiveEvidence(artifactsDir, pageId, opts);
  const domIndexByKey = buildDomIndex(artifactsDir, pageId);
  const analysis = inferResponsiveRules(opts.sets || sets, { domIndexByKey, ...opts });
  return { analysis, css: responsiveCss(analysis), source };
}

// runtime/responsive.js bootstrap — keeps runtime-wired elements hidden by
// INLINE display inside their breakpoint band. The inline state is exactly what
// the existing runtime sidebar toggle swaps (runtimeTemplate.js:280), so the
// captured hamburger reveals and re-hides the collapsed menu with no new
// click-handling code.
function bootstrapScript(wired) {
  return `// runtime/responsive.js — responsive reconstruction bootstrap (task 3.4.7).
// Keeps the mobile-collapsed navigation hidden by INLINE display inside its
// breakpoint band so the runtime's existing sidebar toggle (data-testid="sidebar-*"
// → swaps inline display of [class*='app-sidebar'] elements) can reveal and
// re-hide it. Generated by src/reconstruction/responsive-analyzer.js.
(function () {
  var WIRED = ${JSON.stringify(wired)};
  function apply() {
    for (var i = 0; i < WIRED.length; i++) {
      var w = WIRED[i];
      if (!window.matchMedia) break;
      var m = window.matchMedia("(max-width:" + w.bp + "px)");
      var els = document.querySelectorAll(w.sel);
      for (var k = 0; k < els.length; k++) {
        if (m.matches) { if (els[k].style.display !== "none") els[k].style.display = "none"; }
        else if (els[k].style.display === "none") els[k].style.display = "";
      }
    }
  }
  apply();
  window.addEventListener("resize", apply);
})();`;
}

// editTagAttrs(html, cxIndex, mutate): locate the generated tag whose class
// carries cx-<cxIndex> and rewrite it via mutate(tagString) → tagString.
function editTagAttrs(html, cxIndex, mutate) {
  const m = new RegExp("cx-" + cxIndex + '(?=[" ])').exec(html);
  if (!m) return null;
  const start = html.lastIndexOf("<", m.index);
  const end = html.indexOf(">", m.index);
  if (start < 0 || end < 0 || end <= start) return null;
  const next = mutate(html.slice(start, end + 1));
  if (next === null || next === html.slice(start, end + 1)) return html;
  return html.slice(0, start) + next + html.slice(end + 1);
}

const dropReplayAttrs = (tag) => tag.replace(/\s(?:data-cloner-trigger|data-replay-id)="[^"]*"/g, "");

function addClassToken(tag, token) {
  const m = tag.match(/class="([^"]*)"/);
  if (!m) return tag;
  if (m[1].split(/\s+/).includes(token)) return tag;
  return tag.replace(m[0], `class="${m[1]} ${token}"`);
}

function addAttr(tag, name, value) {
  if (new RegExp(`\\s${name}="`).test(tag)) return tag;
  const m = tag.match(/class="[^"]*"/);
  if (!m) return tag + ` ${name}="${value}"`;
  return tag.replace(m[0], m[0] + ` ${name}="${value}"`);
}

// augmentProjectWithResponsive(outDir, analysis, opts) — applies the inferred
// responsive rules to a GENERATED project (the one-call integration hook for
// reconstructFromArtifacts):
//   1. writes styles/responsive.css (media queries keyed by derived breakpoints),
//   2. links it AFTER styles/components.css in every generated page (the
//      responsive layer must cascade after the desktop geometry that
//      buildComponentCss bakes per element — see generation/project-generator.js:46-50),
//   3. when a collapsed navigation with a captured trigger was detected, maps it
//      onto the runtime's existing sidebar wiring (data-testid="sidebar-nav-toggle"
//      on the trigger + app-sidebar class token on the menu + runtime/responsive.js
//      inline-display bootstrap) and strips the trigger's recorded overlay-replay
//      attrs/record so the two wirings cannot conflict.
// opts: { pages: ["index.html", ...] } — generated files to augment.
// Returns { applied, cssFile, linkInjected, wired, wiredTrigger, wiredMenu,
//           recordsStripped, files, notes }.
export function augmentProjectWithResponsive(outDir, analysis, opts = {}) {
  const pages = opts.pages || ["index.html"];
  const cssFile = opts.cssFile || "styles/responsive.css";
  const runtimeFile = opts.runtimeFile || "runtime/responsive.js";
  const pageFile = opts.pageFile || null;
  const pageId = typeof opts.pageId === "string" ? opts.pageId.replace(/[^A-Za-z0-9_-]/g, "") : "";
  const notes = [];
  const result = { applied: false, cssFile: null, linkInjected: 0, wired: false, wiredTrigger: null, wiredMenu: null, recordsStripped: 0, files: [], notes };
  const assertProjectPath = (rel, directory) => {
    if (typeof rel !== "string" || !rel || (directory && !rel.startsWith(directory + "/"))) {
      throw new Error("responsive output path is invalid");
    }
    const resolved = path.resolve(outDir, rel);
    const root = path.resolve(outDir);
    const relative = path.relative(root, resolved);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error("responsive output path escapes the project");
    }
    if (directory && !relative.replace(/\\/g, "/").startsWith(directory + "/")) {
      throw new Error("responsive output path is invalid");
    }
    return resolved;
  };
  const cssPath = assertProjectPath(cssFile, "styles");
  const runtimePath = assertProjectPath(runtimeFile, "runtime");
  const rules = analysis?.rules || [];
  if (!rules.length && !analysis?.mobileNav) {
    notes.push("no breakpoint evidence — nothing written (uncertainty preserved)");
    return result;
  }
  const cssAnalysis = pageId
    ? {
        ...analysis,
        rules: (analysis?.rules || []).map((rule) => ({
          ...rule,
          selector: rule.selector.startsWith("body > ")
            ? `body[data-page="${pageId}"] > ${rule.selector.slice("body > ".length)}`
            : `body[data-page="${pageId}"] ${rule.selector}`,
        })),
      }
    : analysis;
  const css = responsiveCss(cssAnalysis);
  fs.mkdirSync(path.dirname(cssPath), { recursive: true });
  fs.writeFileSync(cssPath, css);
  result.applied = true;
  result.cssFile = cssFile;

  // ---- runtime wiring for the collapsed navigation (ask step 2) ----
  const mn = analysis.mobileNav;
  let bootstrap = null;
  if (mn && mn.trigger?.selector && mn.menu?.selector && mn.trigger.domIndex !== null && mn.menu.domIndex !== null) {
    result.wired = true;
    result.wiredTrigger = mn.trigger.selector;
    result.wiredMenu = mn.menu.selector;
    bootstrap = bootstrapScript([{ sel: mn.menu.selector, bp: mn.band }]);
    fs.mkdirSync(path.dirname(runtimePath), { recursive: true });
    fs.writeFileSync(runtimePath, bootstrap);
  } else if (mn) {
    notes.push("collapsed nav detected but trigger/menu did not resolve to captured clone elements — CSS-only collapse");
  }

  for (const rel of pages) {
    const fp = assertProjectPath(rel, "");
    if (!fs.existsSync(fp)) continue;
    let html = fs.readFileSync(fp, "utf8");
    const before = html;
    // 1) stylesheet link after components.css (cascade: responsive last)
    if (!html.includes(cssFile)) {
      const link = `<link rel="stylesheet" href="${cssFile}">`;
      if (html.includes('<link rel="stylesheet" href="styles/components.css">')) {
        html = html.replace(
          '<link rel="stylesheet" href="styles/components.css">',
          '<link rel="stylesheet" href="styles/components.css">\n  ' + link,
        );
      } else if (html.includes("</head>")) {
        html = html.replace("</head>", "  " + link + "\n</head>");
      }
      result.linkInjected++;
    }
    // 2) collapsed-nav wiring on the generated elements
    if (bootstrap) {
      const tBefore = html;
      html = editTagAttrs(html, mn.trigger.domIndex, (tag) => addAttr(dropReplayAttrs(tag), "data-testid", mn.trigger.testidAssigned || mn.trigger.testid || "sidebar-nav-toggle"));
      html = editTagAttrs(html, mn.menu.domIndex, (tag) => addClassToken(tag, "app-sidebar"));
      if (html !== tBefore) {
        if (!html.includes(runtimeFile)) {
          html = html.replace(
            '<script src="runtime/interactions.js"></script>',
            `<script src="runtime/interactions.js"></script>\n  <script src="${runtimeFile}"></script>`,
          );
        }
      } else {
        notes.push(`wiring targets not found in ${rel} — trigger/menu cx elements missing`);
      }
    }
    if (html !== before) {
      fs.writeFileSync(fp, html);
      result.files.push(rel);
    }
  }

  // 3) strip the wired trigger's recorded overlay-replay record: findRec would
  //    otherwise hijack the click (structural path/text signature) and open a
  //    recorded overlay instead of letting the runtime's sidebar toggle fire
  if (bootstrap && mn.trigger.domIndex !== null) {
    const runtimePath = path.join(outDir, "runtime", "interactions.js");
    try {
      const src = fs.readFileSync(runtimePath, "utf8");
      const m = src.match(/^window\.__CLONER_INTERACTIONS = (.*);$/m);
      if (m) {
        const recs = JSON.parse(m[1]);
        const kept = recs.filter((r) =>
          r.domIndex !== mn.trigger.domIndex ||
          (pageFile && r.page !== pageFile)
        );
        if (kept.length !== recs.length) {
          fs.writeFileSync(runtimePath, src.replace(m[0], "window.__CLONER_INTERACTIONS = " + JSON.stringify(kept) + ";"));
          result.recordsStripped = recs.length - kept.length;
        }
      }
    } catch (e) {
      notes.push("replay-record strip skipped: " + String(e?.message || e).slice(0, 80));
    }
  }
  return result;
}
