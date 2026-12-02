// Layout analyzer (spec §4 — highest priority): infers per-container layout CSS
// from CAPTURED geometry + computed styles, with a confidence score. No guessing
// from tag names: flex/grid comes from the captured display property, sizes from
// the captured bounding boxes, gaps measured from sibling distance.
//
// Layout DEFECT detection (the header-gap / horizontal-clip class — measures
// the RENDERED clone against the original capture's artifacts) used to live in
// this file: it moved verbatim to ./layout-defects.js (split 2026-11-07) and is
// re-exported below, so every consumer keeps importing it from this path.
import { safeCssValue } from "../../security/css-value.js";

export function analyzeLayout(elements, rectMap) {
  const byIndex = new Map(elements.map((e) => [e.i, e]));
  const layout = {};
  const parseMargins = (value) => {
    const parts = String(value || "0px").trim().split(/\s+/);
    if (!parts.length || parts.length > 4) return { top: 0, right: 0, bottom: 0, left: 0 };
    const px = (raw) => {
      const match = String(raw).match(/^(-?\d+(?:\.\d+)?)px$/);
      return match ? Number(match[1]) : 0;
    };
    const values = parts.map(px);
    if (values.length === 1) return { top: values[0], right: values[0], bottom: values[0], left: values[0] };
    if (values.length === 2) return { top: values[0], right: values[1], bottom: values[0], left: values[1] };
    if (values.length === 3) return { top: values[0], right: values[1], bottom: values[2], left: values[1] };
    return { top: values[0], right: values[1], bottom: values[2], left: values[3] };
  };
  for (const el of elements) {
    if (!el.layout) continue;
    const children = elements.filter((e) => e.parent === el.i);
    if (children.length < 2) { layout[el.i] = null; continue; }
    const rects = children.map((c) => ({ i: c.i, r: rectMap.get(c.i) })).filter((x) => x.r);
    if (rects.length < 2) { layout[el.i] = null; continue; }
    // orientation evidence: do child boxes share rows (horizontal) or columns?
    const sameRow = rects.filter((x, i2) => i2 > 0 && Math.abs(x.r.y - rects[0].r.y) < Math.max(8, rects[0].r.height * 0.25)).length;
    const display = el.layout.display || "";
    const isFlex = display.includes("flex");
    const isGrid = display.includes("grid");
    const dir = el.layout.flexDirection || null;
    // A row flex container can have children on different y coordinates because
    // they are vertically aligned, and a two-child container can never meet the
    // old threshold (the first child was excluded from sameRow). The captured
    // computed direction is direct source evidence and takes precedence.
    const horizontal = isFlex && dir
      ? /^row(?:-reverse)?$/.test(dir)
      : sameRow >= Math.ceil(rects.length * 0.6);
    let confidence = 0.4; // base: rects measured
    if (isFlex || isGrid) confidence += 0.4;        // declared layout captured
    if (rects.length >= 2) confidence += 0.1;        // orientation has measured children
    const sorted = [...rects].sort((a, b) => (horizontal ? a.r.x - b.r.x : a.r.y - b.r.y));
    const sizesMatch = el.layout.gridTemplateColumns && isGrid;
    if (isGrid && sizesMatch) confidence += 0.1;
    // flex-wrap (visual round-1 exp-mw59a16doczk fix): the captured computed
    // value is authoritative; for captures that predate the extractor's
    // flexWrap field, WRAPPING IS MEASURABLE from the child rects themselves —
    // children occupying ≥2 distinct row bands is direct evidence the original
    // laid this flex container out across rows (flex-wrap:wrap). Without it the
    // generator emits a plain flex row, all items land on one line, and the row
    // overflows the viewport (measured: Tradovate clone document scrollWidth
    // 5494px vs the original's 1440px; MuiGrid-container .cx-146's children at
    // y=1286 AND y=1486 while the clone laid them on a single row).
    let flexWrap = el.layout.flexWrap || null;
    const resolvedDir = dir || (horizontal ? "row" : "column");
    if (isFlex && !flexWrap && /row/.test(resolvedDir)) {
      const bandTol = Math.max(8, (rects[0].r.height || 0) * 0.25);
      const ys = rects.map((x) => x.r.y).sort((a, b) => a - b);
      let bands = 1;
      for (let b2 = 1; b2 < ys.length; b2++) {
        if (ys[b2] - ys[b2 - 1] > bandTol) bands++;
      }
      if (bands >= 2) flexWrap = "wrap";
    }
    // Child-to-child box distance is not the CSS gap when margins or flex
    // distribution contribute free space. Computed row/columnGap is direct
    // evidence: null means the browser reported `normal`, whose used gap is
    // zero. Older artifacts without that field use a margin-adjusted fallback.
    const axisGapKey = horizontal ? "columnGap" : "rowGap";
    const hasCapturedAxisGap = Object.prototype.hasOwnProperty.call(el.layout, axisGapKey);
    const hasCapturedGap = Object.prototype.hasOwnProperty.call(el.layout, "gap");
    const hasDirectGapEvidence = hasCapturedAxisGap || hasCapturedGap;
    const directGapValue = el.layout[axisGapKey] ?? el.layout.gap;
    const directGapMatch = String(directGapValue ?? "").trim().match(/^(-?\d+(?:\.\d+)?)px$/);
    let inferredGap = 0;
    if (!hasDirectGapEvidence) {
      const distributesFreeSpace = isFlex &&
        /^(space-between|space-around|space-evenly)$/.test(String(el.layout.justifyContent || ""));
      if (!distributesFreeSpace) {
        const adjustedGaps = [];
        for (let g = 1; g < sorted.length; g++) {
          const previous = sorted[g - 1], next = sorted[g];
          const a = previous.r, b = next.r;
          const previousMargins = parseMargins(byIndex.get(previous.i)?.style?.margin);
          const nextMargins = parseMargins(byIndex.get(next.i)?.style?.margin);
          const previousEndMargin = horizontal ? previousMargins.right : previousMargins.bottom;
          const nextStartMargin = horizontal ? nextMargins.left : nextMargins.top;
          adjustedGaps.push(
            (horizontal ? b.x - (a.x + a.width) : b.y - (a.y + a.height)) -
            previousEndMargin - nextStartMargin
          );
        }
        inferredGap = adjustedGaps.length
          ? Math.max(0, Math.round(adjustedGaps.reduce((sum, gap) => sum + gap, 0) / adjustedGaps.length))
          : 0;
      }
    }
    const gap = directGapMatch
      ? Math.max(0, Math.round(Number(directGapMatch[1])))
      : hasDirectGapEvidence
        ? 0
        : inferredGap;
    layout[el.i] = {
      kind: isGrid ? "grid" : isFlex ? "flex" : horizontal ? "row" : "column",
      horizontal,
      gapPx: gap,
      flexDirection: resolvedDir,
      flexWrap,
      display: el.layout.display || null, // real captured display for faithful emission
      gridTemplateColumns: el.layout.gridTemplateColumns || null,
      justifyContent: el.layout.justifyContent || null,
      alignItems: el.layout.alignItems || null,
      confidence: Math.min(1, +confidence.toFixed(2)),
      uncertain: confidence < 0.6,
    };
  }
  return layout;
}

// token builder (spec §5): normalize captured values into a token layer with
// EXACT original values (hex where possible) — no redesign, no substitutions.
// pageRootStyle (G4.1, additive): { backgroundColor, color, fontFamily,
// fontSize } computed from the live body (html fallback) — the element loop
// samples `body *`, so without it the body rule inherited the most frequent
// ELEMENT background (nginx's black banner → all-black clone). Transparent
// root backgrounds arrive as null and fall back to the legacy var() defaults.
export function buildTokens(designTokensJson, stylesElements, pageRootStyle = null) {
  const toHex = (rgb) => {
    const m = String(rgb || "").match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+%?)\s*)?\)/);
    if (!m) return null;
    // fully transparent — not a real color; mapping it to #000000 turned
    // clone backgrounds black (the 81% pixel-diff class of bug)
    if (m[4] !== undefined && Number(m[4]) === 0) return null;
    return "#" + [m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, "0")).join("").toLowerCase();
  };
  const colors = new Map(), bgs = new Map(), fonts = new Map(), sizes = new Map(), spacing = new Map(), radii = new Map();
  const bump = (map, value) => { if (value) map.set(value, (map.get(value) || 0) + 1); };
  // non-hex fallback must also exclude fully-transparent colors (rgba(...,0))
  const realColor = (v) => {
    const s = String(v || "");
    const m = s.match(/rgba?\(([^)]*)\)/i);
    if (!m) return v || null;
    const parts = m[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length >= 4 && Number(parts[3]) === 0) return null; // alpha 0 → invisible
    return v;
  };
  for (const el of stylesElements || []) {
    const s = el.style || {};
    bump(colors, toHex(s.color) || realColor(s.color));
    bump(bgs, toHex(s.backgroundColor) || realColor(s.backgroundColor));
    bump(fonts, s.fontFamily);
    bump(sizes, s.fontSize);
  }
  for (const [v, n] of designTokensJson?.colors || []) bump(colors, toHex(v) || v);
  for (const [v, n] of designTokensJson?.backgrounds || []) bump(bgs, toHex(v) || v);
  for (const [v, n] of designTokensJson?.radii || []) bump(radii, v);
  for (const [v, n] of designTokensJson?.spacing || []) bump(spacing, v);
  // [value, count] pairs — the honest measured data (verification's HEX stage
  // consumes this shape; tokensCss destructures below)
  const top = (m, n = 10) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
  const bodyBackground = pageRootStyle ? toHex(pageRootStyle.backgroundColor) || realColor(pageRootStyle.backgroundColor) : null;
  const bodyColor = pageRootStyle ? toHex(pageRootStyle.color) || realColor(pageRootStyle.color) : null;
  return {
    colors: top(colors), backgrounds: top(bgs),
    fonts: top(fonts, 4), fontSizes: top(sizes, 8),
    spacing: top(spacing, 8), radii: top(radii, 6),
    bodyBackground, bodyColor,
    sourceEvidence: { stylesElements: (stylesElements || []).length, designTokens: !!designTokensJson, pageRootStyle: !!pageRootStyle },
  };
}

export function tokensCss(tokens) {
  const source = tokens && typeof tokens === "object" && !Array.isArray(tokens) ? tokens : {};
  const lines = [":root {"];
  const addTokens = (rows, prefix) => {
    if (!Array.isArray(rows)) return;
    rows.forEach((row, i) => {
      if (!Array.isArray(row)) return;
      const value = safeCssValue(row[0]);
      if (value !== null) lines.push(`  --${prefix}-${i + 1}: ${value};`);
    });
  };
  addTokens(source.colors, "color");
  addTokens(source.backgrounds, "bg");
  addTokens(source.fontSizes, "fs");
  addTokens(source.radii, "radius");
  const fonts = Array.isArray(source.fonts) ? source.fonts : [];
  const primaryFont = safeCssValue(Array.isArray(fonts[0]) ? fonts[0][0] : null) || "system-ui, sans-serif";
  const secondaryFont = safeCssValue(Array.isArray(fonts[1]) ? fonts[1][0] : null);
  lines.push(`  --font-primary: ${primaryFont};`);
  if (secondaryFont !== null) lines.push(`  --font-secondary: ${secondaryFont};`);
  lines.push("}");
  // the body rule uses the page root's OWN measured background/color when the
  // exploration captured them (G4.1) — when the body is transparent (the common
  // marketing-page case), default to WHITE, never the element-frequency winner:
  // a hero's 60+ colored elements win that vote and paint the whole canvas blue
  // (the solid-blue-hero clone bug — same class as the nginx black-banner bug)
  const bg = safeCssValue(source.bodyBackground) || "#fff";
  const fg = safeCssValue(source.bodyColor) || "var(--color-1, #111)";
  lines.push(`body { margin: 0; background: ${bg}; color: ${fg}; font-family: var(--font-primary); }`);
  return lines.join("\n");
}

// ---- defect half (moved verbatim to layout-defects.js, split 2026-11-07) ----
// layout-analyzer keeps the exact export surface it always had: every defect
// symbol is re-exported from this module path exactly as before (verify.js:22
// and scripts/test-layout-repair.mjs:22 import analyzeLayoutDefects from here).
export {
  analyzeLayoutDefects,
  isHeaderElement,
  pngSize,
  normColor,
  isRealBg,
  selectorOf,
  buildDetections,
  resolveCloneFile,
  HEADER_MIN_CONTENT_PX,
  SECTION_MIN_HEIGHT_PX,
  MAX_SECTIONS_PER_PAGE,
  COLLAPSE_TOLERANCE,
  OVERFLOW_TOLERANCE_PX,
  HEADER_COLLAPSE_RATIO,
  HEADER_CONTENT_FLOOR,
} from "./layout-defects.js";
