// DOM & visual intelligence (spec §9): per-element semantic + geometry +
// computed-style extraction (bounded sample), layout direction/grid/flex
// detection, repeated-component detection, fixed/sticky element detection.
// Runs inside the page — self-contained, no external deps.
export const DOM_EXTRACTOR_SCRIPT = `(() => {
  // canvas/WebGL → <img dataURL snapshot FIRST (same idiom as browser.js
  // serializeEnhanced): charts and order ladders paint into canvases; without
  // this the sampled <canvas> reconstructs as an empty black box. Runs before
  // the element walk so the snapshot <img> is what gets sampled + generated.
  for (const c of document.querySelectorAll("canvas")) {
    try {
      const r = c.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      // only snapshot PAINTED canvases — a blank canvas reconstructs as the
      // same blank box, and mutating it breaks dynamic-region detection
      // (spa-depth suite asserts on raw <canvas> fixtures). Paint check via
      // a 1/16th-scale sample: any non-transparent pixel counts.
      let painted = false;
      try {
        const probe = document.createElement("canvas");
        probe.width = 16; probe.height = 16;
        const pctx = probe.getContext("2d");
        if (pctx) {
          pctx.drawImage(c, 0, 0, 16, 16);
          const px = pctx.getImageData(0, 0, 16, 16).data;
          for (let p = 3; p < px.length; p += 4) { if (px[p] !== 0) { painted = true; break; } }
        }
      } catch { painted = true; /* tainted → assume painted */ }
      if (!painted) continue;
      const img = document.createElement("img");
      img.src = c.toDataURL("image/png");
      img.alt = "captured canvas";
      const cs = getComputedStyle(c);
      for (const p of ["display", "position", "top", "right", "bottom", "left", "width", "height",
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
  const MAX = 1200;
  const MAX_TEXT_PER_ELEMENT = 2000;
  const MAX_TOTAL_TEXT = 512 * 1024;
  const PROPS = ["display","position","flexDirection","justifyContent","alignItems","gap","gridTemplateColumns",
    "padding","margin","backgroundColor","backgroundImage","color","fontFamily","fontSize","fontWeight","lineHeight","letterSpacing",
    "border","borderRadius","opacity","overflow","zIndex","transform"];
  const out = [];
  const sources = []; // record index → source element (real-DOM parent resolution)
  const els = [...document.querySelectorAll("body *")];
  const total = els.length;
  const step = Math.max(1, Math.floor(els.length / MAX));
  const classSigCount = {};
  let capturedTextChars = 0;
  let fixed = [], sticky = [];
  for (let i = 0; i < els.length && out.length < MAX; i += step) {
    const el = els[i];
    const r = el.getBoundingClientRect();
    if (r.width < 2 && r.height < 2) continue;
    const cs = getComputedStyle(el);
    const parentDisplay = el.parentElement ? getComputedStyle(el.parentElement).display : "";
    const isFlexOrGridItem = parentDisplay.includes("flex") || parentDisplay.includes("grid");
    const rawText = el.children.length === 0 ? String(el.innerText || "").trim() : "";
    const remainingTextBudget = Math.max(0, MAX_TOTAL_TEXT - capturedTextChars);
    const text = rawText.slice(0, Math.min(MAX_TEXT_PER_ELEMENT, remainingTextBudget));
    capturedTextChars += text.length;
    const domPath = [];
    for (let current = el; current && current !== document.body; current = current.parentElement) {
      const parent = current.parentElement;
      if (!parent) break;
      domPath.push(Array.prototype.indexOf.call(parent.children, current));
    }
    domPath.reverse();
    const rec = {
      i: out.length,
      domPath: domPath.join("."),
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute("role") || null,
      ariaName: el.getAttribute("aria-label") || null,
      id: el.id || null,
      dataClonerTrigger: el.getAttribute("data-cloner-trigger") || null,
      // canvas-snapshot marker (tag=img, painted canvas replaced in-place):
      // dynamic-region detection reads this instead of the lost tag=canvas
      dataClonerSnap: el.hasAttribute("data-cloner-snap") ? true : null,
      href: el.tagName === "A" ? (el.getAttribute("href") || null) : null,
      src: el.tagName === "IMG" ? (el.currentSrc || el.getAttribute("src") || null) : null,
      alt: el.tagName === "IMG" ? el.getAttribute("alt") : null,
      cls: String(el.className || "").slice(0, 80) || null,
      text: text || null,
      parent: null,
      children: el.children.length,
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      // Keep the legacy integer rect for stable identity/analysis, and retain
      // the browser's subpixel box for CSS emission. Rounding a max-content
      // flex item from 149.17px to 149px can wrap one word and double its
      // height even though every other captured style is exact.
      rectPrecise: {
        x: Math.round(r.x * 1000) / 1000,
        y: Math.round(r.y * 1000) / 1000,
        w: Math.round(r.width * 1000) / 1000,
        h: Math.round(r.height * 1000) / 1000,
      },
      layout: {
        display: cs.display,
        position: cs.position,
        flexDirection: cs.display.includes("flex") ? cs.flexDirection : null,
        flex: cs.flex && cs.flex !== "0 1 auto" ? cs.flex : null,
        minWidth: isFlexOrGridItem && cs.minWidth !== "auto" ? cs.minWidth : null,
        minHeight: cs.minHeight !== "0px" ? cs.minHeight : null,
        // flex-wrap capture (visual round-1 exp-mw59a16doczk fix): MUI Grid
        // containers are display:flex; flex-wrap:wrap — without the captured
        // wrap the generator emits a plain flex row, every item lands on ONE
        // row and the row overflows the viewport (measured: clone document
        // scrollWidth 5494px vs the original's 1440px — the D-grade pixel diff)
        flexWrap: cs.display.includes("flex") ? cs.flexWrap : null,
        gridTemplateColumns: cs.display.includes("grid") ? cs.gridTemplateColumns : null,
        justifyContent: cs.display.includes("flex") ? cs.justifyContent : null,
        alignItems: cs.display.includes("flex") ? cs.alignItems : null,
        gap: cs.gap !== "normal" ? cs.gap : null,
        rowGap: cs.rowGap !== "normal" ? cs.rowGap : null,
        columnGap: cs.columnGap !== "normal" ? cs.columnGap : null,
      },
      style: {
        padding: cs.padding, margin: cs.margin,
        backgroundColor: cs.backgroundColor, color: cs.color,
        backgroundImage: cs.backgroundImage && cs.backgroundImage !== "none" ? cs.backgroundImage.slice(0, 300) : null,
        fontFamily: cs.fontFamily.split(",")[0].replace(/["']/g, ""),
        fontSize: cs.fontSize, fontWeight: cs.fontWeight, lineHeight: cs.lineHeight,
        letterSpacing: cs.letterSpacing,
        // text-align capture (same round-1 evidence): the header nav sits
        // flush-right inside its container via text-align:right and section
        // headings are centered — without the captured value the clone
        // left-aligns both (measured: original nav rect x=590 (right edge
        // flush with its 150..1290 container), clone rendered it at x=150)
        textAlign: cs.textAlign && cs.textAlign !== "start" ? cs.textAlign : null,
        border: cs.borderTopWidth + " " + cs.borderTopStyle + " " + cs.borderTopColor,
        borderRadius: cs.borderRadius, opacity: cs.opacity,
        borderCollapse: el.tagName === "TABLE" ? cs.borderCollapse : null,
        borderSpacing: el.tagName === "TABLE" ? cs.borderSpacing : null,
        tableLayout: el.tagName === "TABLE" ? cs.tableLayout : null,
        overflow: cs.overflow, zIndex: cs.zIndex,
        transform: cs.transform && cs.transform !== "none" ? cs.transform : null,
      },
    };
    out.push(rec);
    sources.push(el);
    if (cs.position === "fixed" && fixed.length < 20) fixed.push({ tag: rec.tag, cls: rec.cls, rect: rec.rect });
    if (cs.position === "sticky" && sticky.length < 20) sticky.push({ tag: rec.tag, cls: rec.cls });
    const sig = rec.tag + "|" + rec.cls;
    if (rec.cls) classSigCount[sig] = (classSigCount[sig] || 0) + 1;
  }
  // resolve parents from the REAL DOM (nearest sampled ancestor), not geometric
  // containment: transform-positioned subtrees (swiper wrappers translated
  // -2000px+ offscreen) have screen rects OUTSIDE their true parents, so
  // containment assigned children to wrong containers and the reconstruction
  // scattered carousels/headers across the document (Tradovate tree-scatter bug).
  const idxOfEl = new Map();
  for (let a = 0; a < out.length; a++) idxOfEl.set(sources[a], a);
  for (let a = 0; a < out.length; a++) {
    let p = sources[a] ? sources[a].parentElement : null;
    let parent = null;
    while (p && p !== document.body) {
      if (idxOfEl.has(p)) { parent = idxOfEl.get(p); break; }
      p = p.parentElement;
    }
    out[a].parent = parent;
  }
  // repeated components: same tag+class signature appearing >= 3 times
  const repeated = Object.entries(classSigCount).filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]).slice(0, 12)
    .map(([sig, n]) => ({ signature: sig.slice(0, 60), count: n }));
  // G4.1 self-reverse (nginx.org): the element loop samples 'body *' — body
  // and html THEMSELVES are never captured, so the token builder had no real
  // page background and picked the most frequent non-transparent ELEMENT bg
  // (nginx's 1440×29 black banner) for the body rule, rendering the whole
  // clone black vs the original's white page (96.9% pixel drift). Capture the
  // page-root computed styles separately (transparent bg → null so callers
  // fall back to their own default instead of mapping alpha-0 to a color).
  const rootStyleOf = (el) => {
    try {
      if (!el) return null;
      const cs = getComputedStyle(el);
      const transparent = (v) => {
        const m = String(v || "").match(/rgba?\(([^)]*)\)/i);
        if (!m) return false;
        const parts = m[1].split(/[\s,/]+/).filter(Boolean);
        return parts.length >= 4 && Number(parts[3]) === 0;
      };
      return {
        backgroundColor: transparent(cs.backgroundColor) ? null : cs.backgroundColor,
        color: transparent(cs.color) ? null : cs.color,
        fontFamily: String(cs.fontFamily || "").split(",")[0].replace(/["']/g, ""),
        fontSize: cs.fontSize,
      };
    } catch { return null; }
  };
  return { total, sampled: out.length, elements: out, repeated, fixed, sticky, bodyStyle: rootStyleOf(document.body), htmlStyle: rootStyleOf(document.documentElement), sampledAt: new Date().toISOString() };
})()`;

// typography analysis from the sampled elements (fonts, sizes, weights, line-heights)
export function analyzeTypography(elements) {
  const agg = {};
  for (const el of elements) {
    if (!el.style?.fontFamily) continue;
    const key = el.style.fontFamily + " | " + el.style.fontSize + " | w" + el.style.fontWeight;
    agg[key] = (agg[key] || 0) + 1;
  }
  return Object.entries(agg).sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([k, n]) => { const [font, size, weight] = k.split(" | "); return { font, size, weight, occurrences: n }; });
}
