// Phase-3.4 responsive reconstruction e2e (task 3.4.7): a fixture with REAL CSS
// media queries at 768/1024 (sidebar hidden, cards reordered, nav collapsed) →
// exploration → responsive-rule inference from captured per-viewport evidence →
// reconstruction → project augmentation → Playwright behavior assertions on the
// CLONE at 1440/768/390 against the ORIGINAL at the same widths.
//
// The pipeline artifact path is exercised across two routes with different
// responsive breakpoints; the direct capture below independently checks the
// richer child-order and navigation evidence used by reconstruction.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { chromium } from "playwright";
// G5.3 SSRF guard: this suite explores a LOOPBACK fixture server — the
// documented opt-in (same pattern as scripts/test-exploration.mjs:1;
// production default stays strict).
process.env.CLONER_ALLOW_PRIVATE_TARGETS = "1";
import { runFixtureExplorationJob } from "./lib/target-authorization-fixture.mjs";
import { reconstructFromArtifacts } from "../src/reconstruction/reconstruction-pipeline.js";
import { summarizeFidelity, verifyProjectVisualCoverage } from "../src/reconstruction/visual-acceptance.js";
import { evaluateVerificationOutcome } from "../src/reconstruction/verification-acceptance.js";
import { analyzeLayout } from "../src/reconstruction/analysis/layout-analyzer.js";
import { buildComponentCss, buildLayoutCss } from "../src/reconstruction/generation/project-generator.js";
import {
  inferResponsiveRules,
  responsiveCss,
  loadResponsiveEvidence,
  buildDomIndex,
  capturePerViewportEvidence,
  augmentProjectWithResponsive,
  breakpointBetween,
  keyOf,
  responsiveElementKey,
  responsiveKeysForElements,
} from "../src/reconstruction/responsive-analyzer.js";
import { responsivePageSite } from "./fixtures/responsive-page.mjs";
import { startFixtureServer } from "./fixtures/server.mjs";
import { DEFAULT_POLICY } from "../src/exploration/exploration-policy.js";

const ROOT = path.resolve(".");
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => { console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`); ok ? pass++ : fail++; };

const VIEWPORTS = DEFAULT_POLICY.viewports; // desktop 1440 / tablet 768 / mobile 390

console.log("\n[0] visual comparison identity gate");
{
  const baseFidelity = {
    pixel: { diffPct: 1, similarityPct: 99, meanDelta: 1 },
    geometry: { paired: 2, matched: 2, mismatched: 0, meanErrorPx: 0, maxErrorPx: 0, deltas: [] },
    typography: { fieldsCompared: 0, compared: 0, mismatchCount: 0, mismatches: [] },
    color: { fieldsCompared: 0, mismatchCount: 0, mismatches: [] },
    screenshotDims: {
      original: { w: 390, h: 844 },
      clone: { w: 390, h: 844 },
    },
  };
  const meta = { pageId: "fixture", file: "index.html", viewport: "mobile", width: 390, height: 844 };
  const ambiguous = summarizeFidelity({
    ...baseFidelity,
    pairing: { ambiguous: 1, unresolved: [{ i: 12, tag: "p", candidates: [{ i: 8 }, { i: 9 }] }] },
  }, meta);
  check("ambiguous element correspondence blocks an otherwise clean geometry comparison",
    !ambiguous.passed &&
    ambiguous.pairing.ambiguous === 1 &&
    ambiguous.checks.identityMeasured &&
    !ambiguous.checks.identityPassed,
    JSON.stringify({ passed: ambiguous.passed, pairing: ambiguous.pairing, checks: ambiguous.checks }));

  const unmeasured = summarizeFidelity(baseFidelity, meta);
  check("missing identity evidence cannot silently pass visual acceptance",
    !unmeasured.passed &&
    unmeasured.pairing.ambiguous === null &&
    !unmeasured.checks.identityMeasured &&
    !unmeasured.checks.identityPassed,
    JSON.stringify({ passed: unmeasured.passed, pairing: unmeasured.pairing, checks: unmeasured.checks }));
}

// ---------- synthetic per-viewport set helpers (pure unit checks) ----------
const el = (tag, cls, display, rect, extra = {}) => ({
  tag, cls, display, rect,
  text: extra.text ?? "", parentKey: extra.parentKey ?? null,
  testid: extra.testid ?? null, role: extra.role ?? null,
  gridTemplateColumns: extra.gridTemplateColumns ?? null,
  flexDirection: extra.flexDirection ?? null,
  minHeight: extra.minHeight ?? null,
  margin: extra.margin ?? null,
  padding: extra.padding ?? null,
  fontSize: extra.fontSize ?? null,
  lineHeight: extra.lineHeight ?? null,
  columnGap: extra.columnGap ?? null,
  rowGap: extra.rowGap ?? null,
  domPath: extra.domPath ?? null,
  key: extra.key ?? null,
});
const setOf = (viewport, width, elements, height = 900) => ({ viewport, width, height, elements });

console.log("\n[0.5] captured layout properties survive analysis and generation");
{
  const header = {
    i: 0, tag: "header", parent: null, children: 3,
    layout: { display: "flex", position: "static", flexDirection: "row", gap: "18px", rowGap: "18px", columnGap: "18px" },
    rect: { x: 0, y: 0, w: 1440, h: 72 },
  };
  const headerKids = [
    { i: 1, tag: "div", parent: 0, children: 0, text: null, layout: { display: "block", position: "static" }, rect: { x: 24, y: 14, w: 220, h: 44 } },
    { i: 2, tag: "button", parent: 0, children: 0, text: "Menu", layout: { display: "inline-flex", position: "static" }, rect: { x: 262, y: 20, w: 80, h: 36 } },
    { i: 3, tag: "nav", parent: 0, children: 1, text: null, layout: { display: "flex", position: "static" }, rect: { x: 1008, y: 14, w: 408, h: 44 } },
  ];
  const pageBody = {
    i: 10, tag: "div", parent: null, children: 2,
    layout: { display: "flex", position: "static", flexDirection: "row", gap: "24px", rowGap: "24px", columnGap: "24px" },
    rect: { x: 0, y: 72, w: 1440, h: 648 },
  };
  const pageBodyKids = [
    { i: 11, tag: "aside", parent: 10, children: 0, rect: { x: 24, y: 96, w: 260, h: 190 } },
    { i: 12, tag: "main", parent: 10, children: 1, rect: { x: 308, y: 96, w: 1108, h: 300 } },
  ];
  const layoutElements = [header, ...headerKids, pageBody, ...pageBodyKids];
  const rectMap = new Map(layoutElements.map((element) => [element.i, {
    x: element.rect.x, y: element.rect.y, width: element.rect.w, height: element.rect.h,
  }]));
  const inferred = analyzeLayout(layoutElements, rectMap);
  check("row flex direction survives different child baselines and retains captured 18px gap",
    inferred[0]?.horizontal === true && inferred[0]?.gapPx === 18,
    JSON.stringify(inferred[0]));
  check("two-child flex row retains captured 24px gap",
    inferred[10]?.horizontal === true && inferred[10]?.gapPx === 24,
    JSON.stringify(inferred[10]));

  const spacedHeader = {
    i: 30, tag: "header", parent: null, children: 3,
    layout: {
      display: "flex", position: "static", flexDirection: "row",
      gap: null, rowGap: null, columnGap: null, justifyContent: "normal",
    },
    rect: { x: 0, y: 0, w: 1440, h: 54 },
    style: {},
  };
  const spacedHeaderKids = [
    { i: 31, tag: "img", parent: 30, children: 0, rect: { x: 28, y: 14, w: 26, h: 26 }, style: { margin: "0px 12px 0px 0px" } },
    { i: 32, tag: "h1", parent: 30, children: 0, rect: { x: 66, y: 14, w: 149, h: 26 }, style: { margin: "0px 1138.44px 0px 0px" } },
    { i: 33, tag: "span", parent: 30, children: 0, rect: { x: 1354, y: 19, w: 58, h: 17 }, style: { margin: "0px" } },
  ];
  const spacedHeaderElements = [spacedHeader, ...spacedHeaderKids];
  const spacedHeaderLayout = analyzeLayout(
    spacedHeaderElements,
    new Map(spacedHeaderElements.map((element) => [element.i, {
      x: element.rect.x, y: element.rect.y, width: element.rect.w, height: element.rect.h,
    }]))
  );
  check("computed normal gap stays zero when flex margins contain wide free space",
    spacedHeaderLayout[30]?.gapPx === 0,
    JSON.stringify(spacedHeaderLayout[30]));
  const spacedHeaderCss = buildComponentCss(spacedHeaderElements, new Map([[30, spacedHeaderLayout[30]]]));
  check("generated header does not turn flex free space into a CSS gap",
    !/\.cx-30 \{[^}]*gap:\d+px/.test(spacedHeaderCss),
    spacedHeaderCss.split("\n").find((line) => line.startsWith(".cx-30")) || "");

  const legacyHeader = {
    ...spacedHeader,
    i: 40,
    layout: { display: "flex", position: "static", flexDirection: "row", justifyContent: "normal" },
  };
  const legacyKids = spacedHeaderKids.map((element, index) => ({
    ...element,
    i: 41 + index,
    parent: 40,
  }));
  const legacyElements = [legacyHeader, ...legacyKids];
  const legacyLayout = analyzeLayout(
    legacyElements,
    new Map(legacyElements.map((element) => [element.i, {
      x: element.rect.x, y: element.rect.y, width: element.rect.w, height: element.rect.h,
    }]))
  );
  check("legacy flex gap fallback subtracts measured child margins",
    legacyLayout[40]?.gapPx <= 1,
    JSON.stringify(legacyLayout[40]));

  const distributedHeader = {
    i: 50, tag: "header", parent: null, children: 3,
    layout: { display: "flex", position: "static", flexDirection: "row", justifyContent: "space-between" },
    rect: { x: 0, y: 0, w: 1440, h: 54 },
  };
  const distributedKids = [
    { i: 51, tag: "span", parent: 50, rect: { x: 28, y: 14, w: 80, h: 26 }, style: { margin: "0px" } },
    { i: 52, tag: "span", parent: 50, rect: { x: 650, y: 14, w: 100, h: 26 }, style: { margin: "0px" } },
    { i: 53, tag: "span", parent: 50, rect: { x: 1332, y: 14, w: 80, h: 26 }, style: { margin: "0px" } },
  ];
  const distributedElements = [distributedHeader, ...distributedKids];
  const distributedLayout = analyzeLayout(
    distributedElements,
    new Map(distributedElements.map((element) => [element.i, {
      x: element.rect.x, y: element.rect.y, width: element.rect.w, height: element.rect.h,
    }]))
  );
  check("legacy space-between distribution is not misclassified as CSS gap",
    distributedLayout[50]?.gapPx === 0,
    JSON.stringify(distributedLayout[50]));

  const contentElements = [
    { i: 20, tag: "header", parent: null, children: 2, text: null, cls: "header-container", rect: { x: 0, y: 0, w: 1440, h: 72 }, layout: header.layout, style: {} },
    { i: 21, tag: "main", parent: 20, children: 2, text: null, cls: "content", rect: { x: 300, y: 80, w: 1100, h: 280 }, layout: { display: "block", position: "static", flex: "1 1 0%", minWidth: "0px" }, style: {} },
    { i: 22, tag: "p", parent: 21, children: 0, text: "A paragraph that should grow with its wrapping.", cls: null, rect: { x: 300, y: 100, w: 1100, h: 18 }, layout: { display: "block", position: "static" }, style: {} },
    { i: 23, tag: "div", parent: 20, children: 0, text: null, cls: "brand-mark", rect: { x: 24, y: 14, w: 220, h: 44 }, layout: { display: "block", position: "static" }, style: {} },
  ];
  const componentCss = buildComponentCss(contentElements, new Map([[20, inferred[0]]]));
  check("generated flex item keeps captured flex growth and zero min-width",
    /\.cx-21 \{[^}]*flex:1 1 0%;[^}]*min-width:0px/.test(componentCss),
    componentCss.split("\n").find((line) => line.startsWith(".cx-21")) || "");
  check("flow content gets natural width and height while empty decoration keeps measured dimensions",
    !/\.cx-21 \{[^}]*height:280px/.test(componentCss) &&
    /\.cx-22 \{[^}]*display:block/.test(componentCss) &&
    !/\.cx-22 \{[^}]*width:1100px/.test(componentCss) &&
    !/\.cx-22 \{[^}]*height:18px/.test(componentCss) &&
    /\.cx-23 \{[^}]*height:44px/.test(componentCss),
    componentCss.split("\n").filter((line) => /\.cx-(21|22|23) \{/.test(line)).join(" | "));
  const rootCss = buildLayoutCss([contentElements[0]], new Map([[20, inferred[0]]]));
  check("root layout generation does not invent a 100vh minimum",
    !rootCss.includes("min-height: 100vh") && rootCss.includes("display: flex"),
    rootCss);
}

console.log("\n[1] uncertainty + breakpoint derivation (pure inference)");
{
  const side = (display) => el("aside", "sidebar container", display, display === "none" ? { x: 0, y: 0, w: 0, h: 0 } : { x: 0, y: 0, w: 260, h: 420 });
  // single viewport → no media queries at all (uncertainty preserved)
  const single = inferResponsiveRules([setOf("desktop", 1440, [side("block")])]);
  check("single-viewport evidence → no media queries", single.mediaQueries.length === 0 && single.rules.length === 0, single.notes.join("; "));
  // hidden only at mobile → breakpoint between 390 and 768
  const a = inferResponsiveRules([
    setOf("mobile", 390, [side("none")]),
    setOf("tablet", 768, [side("block")]),
    setOf("desktop", 1440, [side("block")]),
  ]);
  const ra = a.rules.find((r) => r.kind === "display-flip");
  check("mobile-only flip → band floor((390+768)/2)=579", !!ra && ra.band === 579, ra ? `band ${ra.band}` : "no rule");
  check("breakpoint strictly between observed widths, midpoint not arbitrary", !!ra && ra.between.join(",") === "390,768" && ra.band === Math.floor((390 + 768) / 2) && ra.band > 390 && ra.band < 768, JSON.stringify(ra?.between));
  // hidden at tablet + mobile → breakpoint between 768 and 1440
  const b = inferResponsiveRules([
    setOf("mobile", 390, [side("none")]),
    setOf("tablet", 768, [side("none")]),
    setOf("desktop", 1440, [side("block")]),
  ]);
  const rb = b.rules.find((r) => r.kind === "display-flip");
  check("tablet+mobile flip → band floor((768+1440)/2)=1104", !!rb && rb.band === 1104 && rb.between.join(",") === "768,1440", rb ? `band ${rb.band} between ${rb.between}` : "no rule");
  check("breakpointBetween never brackets without a wider base observation", breakpointBetween([1440], [1440]) === null, "change at every observed width → null");
  const cssA = responsiveCss(b);
  check("media query keyed by derived breakpoint", cssA.includes("@media (max-width: 1104px)") && cssA.includes("display: none"), "");
}
{
  const overviewText = "Operational overview for the workspace";
  const cardText = "Deliveries on schedule";
  const overviewKey = responsiveElementKey({ tag: "p", cls: "", text: overviewText });
  const cardKey = responsiveElementKey({ tag: "p", cls: "", text: cardText });
  const responsiveParagraphs = inferResponsiveRules([
    setOf("mobile", 390, [
      el("p", "", "block", { x: 0, y: 0, w: 342, h: 36 }, { text: overviewText }),
      el("p", "", "block", { x: 0, y: 50, w: 70, h: 30 }, { text: cardText }),
    ]),
    setOf("tablet", 768, [
      el("p", "", "block", { x: 0, y: 0, w: 720, h: 36 }, { text: overviewText }),
      el("p", "", "block", { x: 0, y: 50, w: 194, h: 30 }, { text: cardText }),
    ]),
    setOf("desktop", 1440, [
      el("p", "", "block", { x: 0, y: 0, w: 1108, h: 36 }, { text: overviewText }),
      el("p", "", "block", { x: 0, y: 50, w: 196, h: 30 }, { text: cardText }),
    ]),
  ], {
    domIndexByKey: new Map([
      [overviewKey, { i: 20, root: false }],
      [cardKey, { i: 24, root: false }],
    ]),
  });
  const overviewRule = responsiveParagraphs.rules.find((rule) =>
    rule.kind === "fluid-width" && rule.key === overviewKey
  );
  check("classless same-tag paragraphs remain distinct by captured text identity",
    !!overviewRule &&
    overviewRule.selector === ".cx-20" &&
    overviewRule.props.width === "auto" &&
    !responsiveParagraphs.unmatched.some((entry) => entry.key === overviewKey),
    JSON.stringify({ overviewKey, overviewRule, unmatched: responsiveParagraphs.unmatched }));
}
{
  const shellText = "Centered responsive shell";
  const shellKey = responsiveElementKey({ tag: "header", cls: "site-shell", text: shellText });
  const shell = (viewport, width, x, shellWidth) => setOf(viewport, width, [
    el("header", "site-shell", "block", { x, y: 0, w: shellWidth, h: 96 }, { text: shellText }),
  ]);
  const centered = inferResponsiveRules([
    shell("mobile", 390, 0, 390),
    shell("tablet", 768, 0, 768),
    shell("desktop", 1440, 238, 964),
  ], { domIndexByKey: new Map([[shellKey, { i: 0, root: false }]]) });
  const rule = centered.rules.find((candidate) => candidate.kind === "centered-fluid-container" && candidate.key === shellKey);
  const css = responsiveCss(centered);
  check("centered max-width container releases its desktop offset in narrower viewports",
    rule?.selector === ".cx-0" &&
    rule.band === 1104 &&
    rule.props.width === "auto" &&
    rule.props["max-width"] === "964px" &&
    rule.props["margin-left"] === "auto" &&
    rule.props["margin-right"] === "auto" &&
    !centered.rules.some((candidate) => candidate.kind === "width" && candidate.key === shellKey),
    JSON.stringify(rule || null));
  check("centered container CSS keeps the measured cap and lets narrow block width follow its parent",
    css.includes(".cx-0 { width: auto; max-width: 964px; margin-left: auto; margin-right: auto; }"),
    css);
}
{
  const repeatedCards = [
    { tag: "article", cls: "card", domPath: "1.0.0" },
    { tag: "article", cls: "card", domPath: "1.0.1" },
  ];
  const repeatedKeys = responsiveKeysForElements(repeatedCards);
  const sourceKeys = responsiveKeysForElements(repeatedCards);
  const reordered = responsiveKeysForElements([...repeatedCards].reverse());
  check("repeated same-class components get stable, path-scoped responsive identities",
    repeatedKeys.length === 2 &&
    repeatedKeys[0] !== repeatedKeys[1] &&
    repeatedKeys[0] === sourceKeys[0] &&
    repeatedKeys[1] === sourceKeys[1] &&
    reordered[0] === repeatedKeys[1] &&
    reordered[1] === repeatedKeys[0],
    JSON.stringify({ repeatedKeys, reordered }));

  const gridParentKey = keyOf("section", "cards");
  const gridCapture = (viewport, width, columns, cardWidth) => {
    const elements = [
      el("section", "cards", "grid", { x: 0, y: 0, w: width - 40, h: 400 }, {
        gridTemplateColumns: columns,
        domPath: "0.0",
      }),
      el("article", "card", "block", { x: 20, y: 80, w: cardWidth, h: 160 }, {
        parentKey: gridParentKey,
        domPath: "0.0.0",
      }),
      el("article", "card", "block", { x: 20 + cardWidth + 16, y: 80, w: cardWidth, h: 160 }, {
        parentKey: gridParentKey,
        domPath: "0.0.1",
      }),
    ];
    const keys = responsiveKeysForElements(elements);
    return setOf(viewport, width, elements.map((element, index) => ({ ...element, key: keys[index] })));
  };
  const mobileGrid = gridCapture("mobile", 390, "350px", 350);
  const tabletGrid = gridCapture("tablet", 768, "344px 344px", 344);
  const desktopGrid = gridCapture("desktop", 1440, "442px 442px", 442);
  const repeatedGrid = inferResponsiveRules([
    mobileGrid,
    tabletGrid,
    desktopGrid,
  ], {
    domIndexByKey: new Map([
      [desktopGrid.elements[1].key, { i: 11, root: false }],
      [desktopGrid.elements[2].key, { i: 14, root: false }],
    ]),
  });
  const repeatedCardRules = repeatedGrid.rules.filter((rule) =>
    rule.kind === "grid-track-fluid-width" && /@dom:0\.0\./.test(rule.key)
  );
  const repeatedCardDiscreteRules = repeatedGrid.rules.filter((rule) =>
    rule.kind === "width" && /@dom:0\.0\./.test(rule.key)
  );
  const gridRules = repeatedGrid.rules.filter((rule) => rule.kind === "grid-change" && rule.key === gridParentKey);
  check("grid cards follow measured tracks at both breakpoints without fixed-width overrides",
    repeatedCardRules.length === 4 &&
    repeatedCardRules.every((rule) => [579, 1104].includes(rule.band) && rule.props.width === "100%") &&
    repeatedCardRules.some((rule) => rule.selector === ".cx-11" && rule.band === 1104) &&
    repeatedCardRules.some((rule) => rule.selector === ".cx-14" && rule.band === 579) &&
    repeatedCardDiscreteRules.length === 0,
    JSON.stringify(repeatedCardRules));
  check("nested grid changes retain both tablet tracks and the narrower one-column layout",
    gridRules.some((rule) => rule.band === 1104 && rule.props["grid-template-columns"] === "344px 344px") &&
    gridRules.some((rule) => rule.band === 579 && rule.props["grid-template-columns"] === "350px"),
    JSON.stringify(gridRules));

  const shellKey = keyOf("article", "card-shell");
  const headingKey = responsiveElementKey({ tag: "h2", cls: "", text: "Measured card heading" });
  const flowCard = (viewport, viewportWidth, cardWidth, contentWidth) => setOf(viewport, viewportWidth, [
    el("article", "card-shell", "block", { x: 20, y: 40, w: cardWidth, h: 180 }, {
      key: shellKey,
      padding: "20px",
      domPath: "0.0",
    }),
    el("h2", "", "block", { x: 41, y: 60, w: contentWidth, h: 29 }, {
      key: headingKey,
      parentKey: shellKey,
      text: "Measured card heading",
      padding: "0px",
      domPath: "0.0.0",
    }),
  ]);
  const flowWidth = inferResponsiveRules([
    flowCard("mobile", 390, 350, 308),
    flowCard("tablet", 768, 344, 302),
    flowCard("desktop", 1440, 442, 400),
  ], {
    domIndexByKey: new Map([
      [shellKey, { i: 10, root: false }],
      [headingKey, { i: 11, root: false }],
    ]),
  });
  check("normal-flow card content follows measured parent padding across viewport widths",
    flowWidth.rules.some((rule) =>
      rule.kind === "flow-content-width" &&
      rule.key === headingKey &&
      rule.band === 1104 &&
      rule.props.width === "auto"
    ) &&
    !flowWidth.rules.some((rule) => rule.kind === "width" && rule.key === headingKey),
    JSON.stringify(flowWidth.rules.filter((rule) => rule.key === headingKey)));
}
{
  const shellKey = keyOf("main", "responsive-shell");
  const styleCapture = (viewport, width, padding, fontSize, lineHeight, margin) =>
    setOf(viewport, width, [
      el("main", "responsive-shell", "block", { x: 0, y: 0, w: width, h: 600 }, {
        padding,
        fontSize,
        lineHeight,
        margin,
      }),
    ]);
  const styleRules = inferResponsiveRules([
    styleCapture("mobile", 390, "20px", "36px", "39px", "24px 0px"),
    styleCapture("tablet", 768, "32px", "48px", "52px", "32px 0px"),
    styleCapture("desktop", 1440, "32px", "48px", "52px", "32px 0px"),
  ], { domIndexByKey: new Map([[shellKey, { i: 6, root: false }]]) });
  const rules = styleRules.rules.filter((rule) => rule.kind === "responsive-style");
  check("captured mobile padding and type metrics produce only the bracketed 390↔768 overrides",
    rules.length === 5 &&
    rules.every((rule) => rule.band === 579 && rule.selector === ".cx-6") &&
    rules.some((rule) => rule.props.padding === "20px") &&
    rules.some((rule) => rule.props["font-size"] === "36px") &&
    rules.some((rule) => rule.props["line-height"] === "39px") &&
    rules.some((rule) => rule.props["margin-top"] === "24px") &&
    rules.some((rule) => rule.props["margin-bottom"] === "24px"),
    JSON.stringify(rules));
}
{
  const heroKey = keyOf("section", "hero");
  const titleKey = keyOf("h1", "hero-title");
  const fixture = (viewport, width, titleWidth) => setOf(viewport, width, [
    el("section", "hero", "block", { x: 0, y: 80, w: width, h: 300 }),
    el("h1", "hero-title", "block", { x: 24, y: 80, w: titleWidth, h: 55 }, { parentKey: heroKey, text: "Shipping lanes, visualized" }),
  ]);
  const flow = inferResponsiveRules([
    fixture("mobile", 390, 366),
    fixture("tablet", 768, 744),
    fixture("desktop", 1440, 1416),
  ], { domIndexByKey: new Map([[titleKey, { i: 7, root: false }]]) });
  const titleRule = flow.rules.find((rule) => rule.kind === "fluid-width" && rule.key === titleKey);
  check("fluid normal-flow width uses auto so the captured 24px margin stays inside the viewport",
    titleRule?.selector === ".cx-7" && titleRule.props.width === "auto",
    JSON.stringify(titleRule || null));

  const frameKey = keyOf("div", "frame");
  const contentKey = keyOf("main", "content");
  const flexItem = (viewport, width, contentWidth) => setOf(viewport, width, [
    el("div", "frame", "flex", { x: 0, y: 0, w: width, h: 400 }),
    el("main", "content", "block", { x: 0, y: 0, w: contentWidth, h: 300 }, { parentKey: frameKey }),
  ]);
  const layout = inferResponsiveRules([
    flexItem("mobile", 390, 366),
    flexItem("tablet", 768, 744),
    flexItem("desktop", 1440, 1416),
  ], { domIndexByKey: new Map([[contentKey, { i: 18, root: false }]]) });
  const contentRule = layout.rules.find((rule) => rule.kind === "fluid-width" && rule.key === contentKey);
  check("fluid flex-item width remains explicit within its layout parent",
    contentRule?.selector === ".cx-18" && contentRule.props.width === "100%",
    JSON.stringify(contentRule || null));
}
{
  const pageBodyKey = keyOf("div", "page-body");
  const pageBodySet = (viewport, width, height, minHeight) =>
    setOf(viewport, width, [
      el("div", "page-body", "flex", { x: 0, y: 0, w: 100, h: 200 }, { minHeight }),
    ], height);
  const stable = inferResponsiveRules([
    pageBodySet("mobile", 390, 844, "607.68px"),
    pageBodySet("tablet", 768, 1024, "737.28px"),
    pageBodySet("desktop", 1440, 900, "648px"),
  ], { domIndexByKey: new Map([[pageBodyKey, { i: 10, root: true }]]) });
  const minHeightRule = stable.rules.find((rule) => rule.kind === "viewport-min-height");
  const stableCss = responsiveCss(stable);
  check("stable multi-viewport min-height ratios infer the measured 72vh constraint",
    minHeightRule?.selector === ".cx-10" &&
    minHeightRule.props.height === "auto" &&
    minHeightRule.props["min-height"] === "72vh",
    JSON.stringify(minHeightRule || null));
  check("viewport-relative min-height is emitted outside breakpoint media queries",
    stableCss.includes(".cx-10 { height: auto; min-height: 72vh; }") &&
    !stableCss.split("@media")[1]?.includes("viewport-min-height"),
    stableCss);
  const unstable = inferResponsiveRules([
    pageBodySet("mobile", 390, 844, "600px"),
    pageBodySet("tablet", 768, 1024, "600px"),
    pageBodySet("desktop", 1440, 900, "600px"),
  ], { domIndexByKey: new Map([[pageBodyKey, { i: 10, root: true }]]) });
  check("inconsistent pixel minimums do not become invented viewport units",
    !unstable.rules.some((rule) => rule.kind === "viewport-min-height"),
    JSON.stringify(unstable.rules.filter((rule) => rule.kind === "viewport-min-height")));
}
{
  const headerKey = keyOf("header", "app-header");
  const titleKey = responsiveElementKey({ tag: "h1", cls: "", text: "Meridian Desk" });
  const headerAt = (viewport, width, titleMargin) => setOf(viewport, width, [
    el("header", "app-header", "flex", { x: 0, y: 0, w: width, h: 54 }, {
      flexDirection: "row",
      columnGap: "0px",
      rowGap: "0px",
    }),
    el("h1", "", "block", { x: 66, y: 14, w: 149, h: 26 }, {
      parentKey: headerKey,
      text: "Meridian Desk",
      margin: `0px ${titleMargin}px 0px 0px`,
    }),
    el("span", "clock", "block", { x: width - 86, y: 19, w: 58, h: 17 }, {
      parentKey: headerKey,
      text: "12:34:56",
      margin: "0px",
    }),
  ]);
  const autoMargin = inferResponsiveRules([
    headerAt("mobile", 390, 88),
    headerAt("tablet", 768, 466),
    headerAt("desktop", 1440, 1138),
  ], { domIndexByKey: new Map([[titleKey, { i: 2, root: false }]]) });
  const autoRule = autoMargin.rules.find((rule) =>
    rule.kind === "flex-auto-margin" && rule.key === titleKey
  );
  check("multi-viewport flex free-space evidence restores an authored auto margin",
    autoRule?.selector === ".cx-2" &&
      autoRule.band === null &&
      autoRule.props["margin-right"] === "auto" &&
      autoRule.evidence.computedMargins.join(",") === "88,466,1138" &&
      !autoMargin.rules.some((rule) =>
        rule.kind === "responsive-style" &&
        rule.key === titleKey &&
        rule.props["margin-right"] !== undefined
      ),
    JSON.stringify(autoRule || null));
  const emitted = responsiveCss(autoMargin);
  check("inferred flex auto margin is emitted globally after captured component CSS",
    emitted.includes(".cx-2 { margin-right: auto; } /* flex-auto-margin */") &&
      !emitted.split("@media")[1]?.includes("flex-auto-margin"),
    emitted);

  const fixedMargin = inferResponsiveRules([
    headerAt("mobile", 390, 40),
    headerAt("tablet", 768, 40),
    headerAt("desktop", 1440, 40),
  ], { domIndexByKey: new Map([[titleKey, { i: 2, root: false }]]) });
  check("stable fixed flex margins are not rewritten as auto",
    !fixedMargin.rules.some((rule) => rule.kind === "flex-auto-margin"),
    JSON.stringify(fixedMargin.rules.filter((rule) => rule.kind === "flex-auto-margin")));
}
{
  const cardsKey = keyOf("div", "cards");
  const cards = (viewport, width, height) =>
    setOf(viewport, width, [el("div", "cards", "flex", { x: 0, y: 0, w: width - 48, h: height })]);
  const naturalFlow = inferResponsiveRules([
    cards("mobile", 390, 253),
    cards("tablet", 768, 163),
    cards("desktop", 1440, 163),
  ], { domIndexByKey: new Map([[cardsKey, { i: 21, root: false }]]) });
  const naturalHeight = naturalFlow.rules.find((rule) => rule.kind === "natural-height");
  check("monotonic narrow-screen flex growth releases the captured desktop height",
    naturalHeight?.selector === ".cx-21" &&
    naturalHeight.band === 579 &&
    naturalHeight.props.height === "auto" &&
    naturalHeight.evidence.observedAt.join(",") === "390",
    JSON.stringify(naturalHeight || null));
  const nonMonotonic = inferResponsiveRules([
    cards("mobile", 390, 160),
    cards("tablet", 768, 260),
    cards("desktop", 1440, 163),
  ], { domIndexByKey: new Map([[cardsKey, { i: 21, root: false }]]) });
  check("non-monotonic height changes do not invent a natural-flow rule",
    !nonMonotonic.rules.some((rule) => rule.kind === "natural-height"),
    JSON.stringify(nonMonotonic.rules.filter((rule) => rule.kind === "natural-height")));
}
console.log("\n[2] reorder + collapsed-nav detection (pure inference)");
{
  const domIndex = new Map([
    [keyOf("div", "cards"), { i: 10, root: false }],
    [keyOf("article", "card card-a"), { i: 11, root: false }],
    [keyOf("article", "card card-b"), { i: 12, root: false }],
    [keyOf("article", "card card-c"), { i: 13, root: false }],
    [keyOf("nav", "nav-menu"), { i: 20, root: false }],
    [keyOf("button", "nav-toggle"), { i: 21, root: false }],
  ]);
  const card = (cls, x, parent) => el("article", "card " + cls, "block", { x, y: 40, w: 230, h: 120 }, { parentKey: parent ?? "div.cards" });
  const mkSets = (mobileMenu) => [
    setOf("mobile", 390, [
      el("div", "cards", "flex", { x: 0, y: 0, w: 380, h: 400 }, { parentKey: "main.content" }),
      card("card-b", 0), card("card-a", 250), card("card-c", 500),
      mobileMenu ? el("nav", "nav-menu", "none", { x: 0, y: 0, w: 0, h: 0 }, { parentKey: "header.header-container" })
                 : el("nav", "nav-menu", "flex", { x: 500, y: 14, w: 420, h: 36 }, { parentKey: "header.header-container" }),
      el("button", "nav-toggle", "inline-flex", { x: 300, y: 14, w: 80, h: 36 }, { parentKey: "header.header-container", text: "Menu" }),
    ]),
    setOf("tablet", 768, [
      el("div", "cards", "flex", { x: 0, y: 0, w: 720, h: 400 }, { parentKey: "main.content" }),
      card("card-b", 0), card("card-a", 250), card("card-c", 500),
      mobileMenu ? el("nav", "nav-menu", "none", { x: 0, y: 0, w: 0, h: 0 }, { parentKey: "header.header-container" })
                 : el("nav", "nav-menu", "flex", { x: 500, y: 14, w: 420, h: 36 }, { parentKey: "header.header-container" }),
      el("button", "nav-toggle", "inline-flex", { x: 300, y: 14, w: 80, h: 36 }, { parentKey: "header.header-container", text: "Menu" }),
    ]),
    setOf("desktop", 1440, [
      el("div", "cards", "flex", { x: 0, y: 0, w: 1160, h: 400 }, { parentKey: "main.content" }),
      card("card-a", 0), card("card-b", 250), card("card-c", 500),
      el("nav", "nav-menu", "flex", { x: 500, y: 14, w: 420, h: 36 }, { parentKey: "header.header-container" }),
      el("button", "nav-toggle", "inline-flex", { x: 300, y: 14, w: 80, h: 36 }, { parentKey: "header.header-container", text: "Menu" }),
    ]),
  ];
  const reorder = inferResponsiveRules(mkSets(false), { domIndexByKey: domIndex });
  const orderRules = reorder.rules.filter((r) => r.kind === "reorder");
  check("reorder detected → total order rules at derived band", orderRules.length === 3 && orderRules.every((r) => r.band === 1104), orderRules.map((r) => `${r.key}→${r.props.order}`).join(", "));
  const bRule = orderRules.find((r) => r.key === keyOf("article", "card card-b"));
  const aRule = orderRules.find((r) => r.key === keyOf("article", "card card-a"));
  check("narrow-viewport sequence B,A,C emitted as order props", bRule?.props.order === 0 && aRule?.props.order === 1, `B=${bRule?.props.order} A=${aRule?.props.order}`);
  check("clone selectors resolved via dom index", orderRules.every((r) => /^\.cx-\d+$/.test(r.selector)), orderRules.map((r) => r.selector).join(", "));

  const collapsed = inferResponsiveRules(mkSets(true), { domIndexByKey: domIndex });
  check("collapsed nav detected with trigger + menu", !!collapsed.mobileNav && collapsed.mobileNav.menu.key === keyOf("nav", "nav-menu") && collapsed.mobileNav.trigger.key === keyOf("button", "nav-toggle"), JSON.stringify(collapsed.mobileNav?.menu ?? null));
  check("runtime sidebar wiring assigned when source has no sidebar-* testid", collapsed.mobileNav?.wiredByRuntime === false && collapsed.mobileNav.trigger.testidAssigned === "sidebar-nav-toggle", "");
  const menuRule = collapsed.rules.find((r) => r.key === keyOf("nav", "nav-menu") && r.kind === "display-flip");
  check("runtime-wired menu rule excluded from responsive.css (bootstrap + runtime toggle own it)", menuRule?.runtimeWired === true && !responsiveCss(collapsed).includes(".cx-20"), "");
  const cssOnly = inferResponsiveRules(mkSets(true).map((s) => ({ ...s, elements: s.elements.filter((e) => e.cls !== "nav-toggle") })), { domIndexByKey: domIndex });
  check("no trigger captured → CSS-only collapse, no mobileNav wiring", cssOnly.mobileNav === null && cssOnly.rules.some((r) => r.kind === "display-flip" && r.key === keyOf("nav", "nav-menu")), cssOnly.notes.join("; "));
}

// ---------- fixture server + exploration ----------
console.log("\n[3] exploration of the responsive fixture");
const site = await startFixtureServer(responsivePageSite);
const { jobId, artifactsDir, manifest } = await runFixtureExplorationJob({
  url: site.base + "/",
  artifactsRoot: path.join(ROOT, "artifacts"),
  config: { policy: { budgets: { maxRoutes: 2, maxStatesPerPage: 4, maxInteractionsPerState: 8, maxTotalTimeMs: 150000 } } },
});
check("exploration completed", manifest.status === "completed", manifest.status);
check("two routes explored for page-scoped responsive evidence", manifest.coverage.routesExplored === 2, String(manifest.coverage.routesExplored));

let responsive = null;
try { responsive = JSON.parse(fs.readFileSync(path.join(artifactsDir, "pages", "page-001", "responsive.json"), "utf8")); } catch {}
check("responsive.json written for page-001", !!responsive && Array.isArray(responsive.captures), responsive ? `${responsive.captures.length} capture(s)` : "missing");
check("responsive.json carries the non-primary viewports (768 + 390)", !!responsive && responsive.captures.map((c) => c.width).join(",") === "768,390", responsive ? responsive.captures.map((c) => c.width).join(",") : "—");
check("responsive captures include full element evidence", !!responsive && responsive.captures.every((c) => Array.isArray(c.elements) && c.elements.length > 0), "");
const tabCap = responsive?.captures?.find((c) => c.width === 768);
const sideCont = tabCap?.elements?.find((c) => /sidebar/.test(c.cls || ""));
check("page-001 responsive evidence records sidebar hidden at tablet", !!sideCont && sideCont.display === "none", sideCont ? `cls="${sideCont.cls}" display=${sideCont.display}` : "sidebar not captured");
let responsivePage2 = null;
try { responsivePage2 = JSON.parse(fs.readFileSync(path.join(artifactsDir, "pages", "page-002", "responsive.json"), "utf8")); } catch {}
check("page-002 receives its own responsive captures", !!responsivePage2 && responsivePage2.captures.length === 2, responsivePage2?.captures?.map((c) => c.width).join(",") || "missing");
const page2TabletSidebar = responsivePage2?.captures?.find((c) => c.width === 768)?.elements?.find((c) => /sidebar/.test(c.cls || ""));
check("page-002 retains its distinct tablet sidebar behavior", !!page2TabletSidebar && page2TabletSidebar.display !== "none", page2TabletSidebar?.display || "sidebar not captured");

// ---------- pipeline-evidence path: dom.json (desktop) + responsive.json ----------
console.log("\n[4] inference from the pipeline's responsive.json");
const domIndex = buildDomIndex(artifactsDir, "page-001");
const { sets: pipeSets, source } = loadResponsiveEvidence(artifactsDir, "page-001");
check("pipeline evidence = primary(dom.json) + 2 responsive captures", pipeSets.length === 3 && pipeSets.map((s) => s.width).sort((a, b) => a - b).join(",") === "390,768,1440", pipeSets.map((s) => s.width).join(","));
const pipeAnalysis = inferResponsiveRules(pipeSets, { domIndexByKey: domIndex });
const pipeSide = pipeAnalysis.rules.find((r) => r.kind === "display-flip" && /sidebar/.test(r.key));
check("sidebar display-flip inferred from responsive.json", !!pipeSide && pipeSide.band === 1104, pipeSide ? `band ${pipeSide.band}` : `rules: ${pipeAnalysis.rules.map((r) => r.kind + ":" + r.key).join("; ") || "none"}`);
check("pipeline breakpoints are bracketed by observed viewport pairs",
  pipeAnalysis.breakpoints.some((bp) => bp.between.join(",") === "768,1440") &&
  pipeAnalysis.breakpoints.some((bp) => bp.between.join(",") === "390,768"),
  JSON.stringify(pipeAnalysis.breakpoints));
check("sidebar mapped to a captured clone element", !!pipeSide && /^(body > )?\.cx-\d+$/.test(pipeSide.selector || ""), pipeSide?.selector || "no selector");
check("hidden-sidebars metadata with runtime wiring note", pipeAnalysis.sidebars.length === 1 && /runtimeTemplate/.test(pipeAnalysis.sidebars[0].runtimeWiring), "");
check("pipeline path infers sidebar, reorder, and nav behavior from captured elements",
  pipeAnalysis.rules.some((r) => r.kind === "display-flip" && /sidebar/.test(r.key)) &&
  pipeAnalysis.rules.some((r) => r.kind === "reorder") &&
  !!pipeAnalysis.mobileNav,
  pipeAnalysis.rules.map((r) => r.kind + ":" + r.key).join("; "));
check("fluid containers are distinguished from discrete width steps",
  Object.entries({
    "header-container": "auto",
    "page-body": "auto",
    content: "100%",
    cards: "auto",
  }).every(([name, width]) =>
    pipeAnalysis.rules.some((r) => r.kind === "fluid-width" && r.key.includes(name) && r.props.width === width)
  ),
  pipeAnalysis.rules.filter((r) => r.kind === "fluid-width").map((r) => r.key).join(", "));
check("responsive.css text carries the evidence-derived breakpoint", responsiveCss(pipeAnalysis).includes("@media (max-width: 1104px)"), "");
const pipeMinHeight = pipeAnalysis.rules.find((rule) =>
  rule.kind === "viewport-min-height" && rule.key.includes("page-body")
);
check("pipeline evidence infers page-body min-height from all viewport heights",
  pipeMinHeight?.props["min-height"] === "72vh" && pipeMinHeight.evidence.viewportHeights.length === 3,
  JSON.stringify(pipeMinHeight || null));
check("pipeline responsive CSS keeps the viewport-relative constraint outside media queries",
  responsiveCss(pipeAnalysis).includes(`${pipeMinHeight?.selector} { height: auto; min-height: 72vh; }`) &&
  !responsiveCss(pipeAnalysis).split("@media")[1]?.includes("viewport-min-height"),
  "");

// ---------- rich per-viewport capture on the original fixture ----------
console.log("\n[5] full inference from multi-viewport capture (reorder, collapse, widths)");
const browser = await chromium.launch({ headless: true }).catch(() => chromium.launch({ headless: true, channel: "msedge" }));
const probePage = await browser.newPage();
await probePage.goto(site.base + "/", { waitUntil: "domcontentloaded" });
await probePage.waitForTimeout(300);
const richSets = await capturePerViewportEvidence(probePage, VIEWPORTS);
check("rich capture at all three policy viewports", richSets.length === 3 && richSets.map((s) => s.width).join(",") === "1440,768,390", richSets.map((s) => s.width + ":" + s.elements.length + "el").join(", "));
let noDeadlineViewport = { width: 1440, height: 900 };
const noDeadlinePage = {
  viewportSize: () => noDeadlineViewport,
  setViewportSize: async (viewport) => { noDeadlineViewport = viewport; },
  waitForTimeout: async () => {},
  evaluate: async () => ({ innerWidth: noDeadlineViewport.width, innerHeight: noDeadlineViewport.height, elements: [] }),
};
const explicitNullDeadlineSets = await capturePerViewportEvidence(
  noDeadlinePage,
  [{ name: "tablet", width: 768, height: 1024 }],
  { deadlineAt: null, waitMs: 0 },
);
check("null responsive deadline is treated as unbounded", explicitNullDeadlineSets.length === 1);
const analysis = inferResponsiveRules(richSets, { domIndexByKey: domIndex });
const side = analysis.rules.find((r) => r.kind === "display-flip" && /sidebar/.test(r.key));
check("sidebar hidden rule (band 1104, between 768 and 1440)", !!side && side.band === 1104 && side.between.join(",") === "768,1440", side ? `${side.selector} @${side.band}` : "no rule");
const orderRules = analysis.rules.filter((r) => r.kind === "reorder");
const cardB = orderRules.find((r) => /card-b/.test(r.key));
const cardA = orderRules.find((r) => /card-a/.test(r.key));
check("card reorder inferred (B before A at narrow widths)", orderRules.length === 3 && cardB?.props.order === 0 && cardA?.props.order === 1, orderRules.map((r) => `${r.key}→order ${r.props.order}`).join(", "));
check("collapsed nav wired (trigger + menu resolved to clone elements)", !!analysis.mobileNav && /^\.cx-\d+$/.test(analysis.mobileNav.trigger.selector || "") && /^\.cx-\d+$/.test(analysis.mobileNav.menu.selector || ""), analysis.mobileNav ? `${analysis.mobileNav.trigger.selector} → ${analysis.mobileNav.menu.selector}` : "no mobileNav");
const widthRules = analysis.rules.filter((r) => r.kind === "width" && /brand/.test(r.key));
check("brand width step rules in both derived bands", widthRules.length === 2 && widthRules.map((r) => r.band).sort((a, b) => b - a).join(",") === "1104,579", widthRules.map((r) => `@${r.band} ${r.props.width}`).join(", "));
check("breakpoints are exactly the midpoints between observed widths", JSON.stringify(analysis.breakpoints) === JSON.stringify([{ maxWidth: 1104, between: [768, 1440] }, { maxWidth: 579, between: [390, 768] }]), JSON.stringify(analysis.breakpoints));
const css = responsiveCss(analysis);
check("responsive.css keyed by derived breakpoints only", css.includes("@media (max-width: 1104px)") && css.includes("@media (max-width: 579px)"), "");
const menuSel = analysis.mobileNav?.menu?.selector;
check("runtime-wired menu rule NOT emitted as CSS (bootstrap owns it)", !!menuSel && !css.split("\n").some((l) => l.trim().startsWith(menuSel + " { display: none")), `menu ${menuSel} absent from responsive.css`);
await probePage.close();

// ---------- reconstruction + augmentation ----------
console.log("\n[6] reconstruct + augment the generated project");
const outDir = path.join(ROOT, "artifacts", jobId + "-project");
const rec = await reconstructFromArtifacts(artifactsDir, { outDir, interactionRecords: [] });
check("reconstruction ok", rec.ok === true, "rounds: " + rec.report.rounds.length);
const pageFiles = Object.fromEntries((rec.report.pageFiles || []).map((p) => [p.pageId, p.file]));
check("reconstruction report maps each source page to its generated file",
  pageFiles["page-001"] === "index.html" && pageFiles["page-002"] === "secondary.html",
  JSON.stringify(pageFiles));
check("responsive inference emits separate CSS for the second page",
  fs.existsSync(path.join(outDir, "styles", "responsive-page-002.css")) &&
  /max-width: 579px/.test(fs.readFileSync(path.join(outDir, "styles", "responsive-page-002.css"), "utf8")),
  "page-002 breakpoint should be derived from 390px/768px evidence");
check("each generated page links only its own responsive sheet",
  fs.readFileSync(path.join(outDir, "secondary.html"), "utf8").includes('href="styles/responsive-page-002.css"') &&
  !fs.readFileSync(path.join(outDir, "secondary.html"), "utf8").includes('href="styles/responsive.css"'),
  "");
const visualCoverage = await verifyProjectVisualCoverage(outDir, artifactsDir);
const sourceManifest = JSON.parse(fs.readFileSync(path.join(artifactsDir, "manifest.json"), "utf8"));
check("visual verifier evaluates both pages at all three recorded viewports",
  visualCoverage.expected === 6 &&
  visualCoverage.measured === 6 &&
  visualCoverage.expectedComparisons.length === 6 &&
  visualCoverage.expectedComparisons.every(({ pageId, viewport }) =>
    visualCoverage.comparisons.some((comparison) =>
      comparison.pageId === pageId && comparison.viewport === viewport
    )
  ),
  `${visualCoverage.measured}/${visualCoverage.expected}; expected identities=${visualCoverage.expectedComparisons.length}; limitations=${visualCoverage.limitations.join("; ")}`);
const integratedVisualAcceptance = evaluateVerificationOutcome({
  stages: ["functional", "optimization-completeness", "visual"].map((stage) => ({
    stage,
    passed: true,
    checks: [{ name: `${stage} fixture check`, ok: true }],
  })),
  flowMatrix: {
    flows: [{
      id: "responsive-fixture",
      pageId: "page-001",
      page: "index.html",
      cases: [{
        id: "responsive-fixture-H1",
        kind: "happy-replay",
        trigger: "t1",
        result: "pass",
        evidence: { detail: "fixture replay completed" },
      }],
    }],
    bugs: [],
    coverage: {
      expectedFlows: 1,
      generatedFlows: 1,
      omittedFlows: 0,
      expectedReplayCases: 1,
      generatedReplayCases: 1,
      omittedReplayCases: 0,
      complete: true,
    },
  },
  sourceManifest,
  visualCoverage,
  visualRequired: true,
});
check("final acceptance agrees with the complete helper-produced page/viewport set",
  integratedVisualAcceptance.passed === true,
  JSON.stringify(integratedVisualAcceptance.visualEvidence));
check("every measured visual comparison reports resolved element identity",
  visualCoverage.comparisons.length === 6 &&
  visualCoverage.comparisons.every((comparison) =>
    Number.isInteger(comparison.pairing?.ambiguous) &&
    comparison.checks?.identityMeasured === true &&
    comparison.checks?.identityPassed === (comparison.pairing.ambiguous === 0)
  ),
  visualCoverage.comparisons.map((comparison) =>
    `${comparison.pageId}/${comparison.viewport}: ambiguous=${comparison.pairing?.ambiguous ?? "unmeasured"}`
  ).join(", "));
const manifestPath = path.join(artifactsDir, "manifest.json");
const originalManifestBytes = fs.readFileSync(manifestPath);
let invalidViewportCoverage;
try {
  const malformedManifest = JSON.parse(originalManifestBytes.toString("utf8"));
  malformedManifest.configuration.viewportSpecs = [
    { name: "desktop", width: 1440, height: 900, primary: true },
    { name: "tablet", width: 0, height: 1024, primary: false },
    { name: "mobile", width: 390, height: 0, primary: false },
  ];
  fs.writeFileSync(manifestPath, JSON.stringify(malformedManifest, null, 2));
  invalidViewportCoverage = await verifyProjectVisualCoverage(outDir, artifactsDir);
} finally {
  fs.writeFileSync(manifestPath, originalManifestBytes);
}
check("invalid viewport specs block visual acceptance instead of being silently filtered",
  invalidViewportCoverage?.passed === false &&
  invalidViewportCoverage?.limitations.some((limitation) => /viewport specifications are missing or invalid/.test(limitation)),
  `passed=${invalidViewportCoverage?.passed} expected=${invalidViewportCoverage?.expected} measured=${invalidViewportCoverage?.measured} limitations=${invalidViewportCoverage?.limitations.join("; ")}`);
const aug = augmentProjectWithResponsive(outDir, analysis, { pages: ["index.html"], pageId: "page-001" });
check("responsive.css written into the project", aug.applied && fs.existsSync(path.join(outDir, "styles", "responsive.css")), aug.cssFile || "missing");
const generatedResponsiveCss = fs.readFileSync(path.join(outDir, "styles", "responsive.css"), "utf8");
check("generated page stylesheet preserves measured viewport-relative minimum height",
  /body\[data-page="page-001"\] \.cx-\d+ \{ height: auto; min-height: 72vh; \}/.test(generatedResponsiveCss),
  generatedResponsiveCss.split("\n").find((line) => line.includes("viewport-min-height")) || "");
const generatedComponentsCss = fs.readFileSync(path.join(outDir, "styles", "components.css"), "utf8");
const generatedDom = JSON.parse(fs.readFileSync(path.join(artifactsDir, "pages", "page-001", "dom.json"), "utf8"));
const indexForClass = (token) => generatedDom.elements.find((element) => String(element.cls || "").split(/\s+/).includes(token))?.i;
const componentRule = (token) => generatedComponentsCss.split("\n").find((line) => line.includes(`.cx-${indexForClass(token)} {`)) || "";
const responsiveCardsAutoLine = generatedResponsiveCss.split("\n").find((line) =>
  line.includes(`.cx-${indexForClass("cards")} { height: auto; }`) && line.includes("natural-height")
);
const naturalHeightBandOffset = generatedResponsiveCss.indexOf("@media (max-width: 579px)");
const responsiveCardsAutoOffset = responsiveCardsAutoLine
  ? generatedResponsiveCss.indexOf(responsiveCardsAutoLine)
  : -1;
check("generated responsive CSS releases the cards height only at the observed mobile band",
  naturalHeightBandOffset >= 0 &&
  responsiveCardsAutoOffset > naturalHeightBandOffset &&
  responsiveCardsAutoLine.includes("observed at 390px"),
  responsiveCardsAutoLine || "natural-height rule missing");
check("generated component CSS retains header and page-body flex gaps",
  componentRule("header-container").includes("gap:18px") &&
  componentRule("page-body").includes("gap:24px"),
  [componentRule("header-container"), componentRule("page-body")].join(" | "));
check("normal-flow cards container is sized by its narrowed content parent",
  componentRule("cards").includes("display:flex") &&
  !componentRule("cards").includes("width:1108px"),
  componentRule("cards"));
check("generated component CSS preserves the measured flex item constraints",
  componentRule("content").includes("flex:1 1 0%") &&
  componentRule("content").includes("min-width:0px"),
  componentRule("content"));
check("generated base layout uses measured border-box geometry",
  fs.readFileSync(path.join(outDir, "styles", "layout.css"), "utf8").includes("*, *::before, *::after { box-sizing: border-box; }"),
  "");
const indexHtml = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
const linkPos = indexHtml.indexOf('href="styles/responsive.css"');
const compPos = indexHtml.indexOf('href="styles/components.css"');
check("responsive.css linked after components.css (cascade wins)", linkPos > compPos && compPos > 0, `components@${compPos} responsive@${linkPos}`);
check("hamburger mapped to the runtime's sidebar toggle (data-testid)", aug.wired && indexHtml.includes('data-testid="sidebar-nav-toggle"'), aug.wiredTrigger || "not wired");
check("collapsible menu carries the runtime's app-sidebar hook class", new RegExp('class="cx-\\d+ nav-menu app-sidebar"').test(indexHtml), "");
const bootstrapPath = path.join(outDir, "runtime", "responsive.js");
check("runtime/responsive.js bootstrap emitted with the derived band", fs.existsSync(bootstrapPath) && /"bp":1104/.test(fs.readFileSync(bootstrapPath, "utf8")), "");
check("wired trigger carries no overlay-replay attrs", !/data-(cloner-trigger|replay-id)="[^"]*"[^>]*class="[^"]*nav-toggle/.test(indexHtml) && !/class="[^"]*nav-toggle[^"]*"[^>]*data-(cloner-trigger|replay-id)/.test(indexHtml), "");
const runtimeSrc = fs.readFileSync(path.join(outDir, "runtime", "interactions.js"), "utf8");
let recCount = -1;
try { recCount = JSON.parse(runtimeSrc.match(/^window\.__CLONER_INTERACTIONS = (.*);$/m)[1]).length; } catch {}
check("wired trigger's replay records stripped (no findRec hijack)", recCount === 0, `${recCount} record(s) left`);

// ---------- behavior: clone vs original at 1440 / 768 / 390 ----------
console.log("\n[7] Playwright behavior — clone vs original at 1440/768/390");
const cloneSrv = http.createServer((req, res) => {
  const rel = decodeURIComponent((req.url || "/").split("?")[0]).replace(/^\/+/, "") || "index.html";
  const fp = path.join(outDir, rel);
  if (!fp.startsWith(outDir) || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) { res.writeHead(404); res.end("nf"); return; }
  const types = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8" };
  res.writeHead(200, { "content-type": types[path.extname(fp)] || "application/octet-stream" });
  res.end(fs.readFileSync(fp));
});
await new Promise((r) => cloneSrv.listen(0, "127.0.0.1", r));
const cloneBase = "http://127.0.0.1:" + cloneSrv.address().port;

const measure = async (page, url, vp) => {
  await page.setViewportSize({ width: vp.width, height: vp.height });
  await page.goto(url, { waitUntil: "load" });
  await page.waitForTimeout(400);
  return page.evaluate(() => {
    const disp = (sel) => { const n = document.querySelector(sel); return n ? getComputedStyle(n).display : null; };
    const rect = (sel) => {
      const n = document.querySelector(sel);
      if (!n) return null;
      const r = n.getBoundingClientRect();
      const cs = getComputedStyle(n);
      return {
        x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
        gap: parseFloat(cs.columnGap) || 0,
        flex: cs.flex,
        minWidth: cs.minWidth,
        minHeight: cs.minHeight,
      };
    };
    const cards = [...document.querySelectorAll(".cards > *")].map((n) => {
      const r = n.getBoundingClientRect();
      const h = n.querySelector("h1,h2,h3,h4");
      return {
        t: ((h ? h.textContent : n.textContent) || "").trim().slice(0, 8),
        x: Math.round(r.x), y: Math.round(r.y), h: Math.round(r.height),
      };
    }).sort((a, b) => (a.y - b.y) || (a.x - b.x));
    return {
      sidebar: disp(".sidebar"), menu: disp(".nav-menu"), toggle: disp(".nav-toggle"),
      brandW: rect(".brand-mark")?.w ?? null,
      cardOrder: cards.map((c) => c.t),
      cardHeights: Object.fromEntries(cards.map((c) => [c.t, c.h])),
      header: rect(".header-container"),
      toggleRect: rect(".nav-toggle"),
      menuRect: rect(".nav-menu"),
      pageBody: rect(".page-body"),
      content: rect(".content"),
      introText: document.querySelector(".content > p")?.textContent || null,
    };
  });
};
const toggleMenu = async (page) => {
  await page.click(".nav-toggle");
  await page.waitForTimeout(200);
  return page.evaluate(() => getComputedStyle(document.querySelector(".nav-menu")).display);
};

const ctx = await browser.newContext();
const origPage = await ctx.newPage();
const clonePage = await ctx.newPage();
const results = {};
for (const vp of VIEWPORTS) {
  const original = await measure(origPage, site.base + "/", vp);
  const clone = await measure(clonePage, cloneBase + "/", vp);
  results[vp.name] = { original, clone };
  const same = (k) => JSON.stringify(clone[k]) === JSON.stringify(original[k]);
  if (vp.name === "desktop") {
    check("desktop: sidebar visible in both", clone.sidebar !== "none" && original.sidebar !== "none", `clone=${clone.sidebar} original=${original.sidebar}`);
    check("desktop: nav menu visible in both", clone.menu !== "none" && original.menu !== "none", `clone=${clone.menu} original=${original.menu}`);
    check("desktop: card order matches original (A,B,C)", same("cardOrder") && clone.cardOrder.join(",") === "Card A,Card B,Card C", clone.cardOrder.join(","));
    check("desktop: brand width unchanged", Math.abs((clone.brandW || 0) - (original.brandW || 0)) <= 6, `clone=${clone.brandW}px original=${original.brandW}px`);
    check("desktop: captured header gap and navigation positions match",
      Math.abs(clone.header.gap - original.header.gap) <= 1 &&
      Math.abs(clone.toggleRect.x - original.toggleRect.x) <= 2 &&
      Math.abs(clone.menuRect.x - original.menuRect.x) <= 2,
      JSON.stringify({ original: { gap: original.header.gap, toggleX: original.toggleRect.x, menuX: original.menuRect.x }, clone: { gap: clone.header.gap, toggleX: clone.toggleRect.x, menuX: clone.menuRect.x } }));
  } else if (vp.name === "tablet") {
    check("tablet: sidebar hidden — per the original", original.sidebar === "none" && clone.sidebar === "none", `clone=${clone.sidebar} original=${original.sidebar}`);
    check("tablet: card order matches original (B,A,C)", same("cardOrder") && clone.cardOrder.join(",") === "Card B,Card A,Card C", clone.cardOrder.join(","));
    check("tablet: nav collapsed — per the original", original.menu === "none" && clone.menu === "none", `clone=${clone.menu} original=${original.menu}`);
    check("tablet: brand width matches original", Math.abs((clone.brandW || 0) - (original.brandW || 0)) <= 6, `clone=${clone.brandW}px original=${original.brandW}px`);
    check("tablet: flex content position and width match",
      Math.abs(clone.content.x - original.content.x) <= 2 &&
      Math.abs(clone.content.w - original.content.w) <= 2 &&
      Math.abs(clone.content.h - original.content.h) <= 2,
      JSON.stringify({ original: original.content, clone: clone.content }));
  } else {
    check("mobile: sidebar hidden in both", clone.sidebar === "none" && original.sidebar === "none", `clone=${clone.sidebar} original=${original.sidebar}`);
    check("mobile: card order matches original", same("cardOrder"), `clone=${clone.cardOrder.join(",")} original=${original.cardOrder.join(",")}`);
    check("mobile: nav collapsed before the toggle", clone.menu === "none" && original.menu === "none", `clone=${clone.menu} original=${original.menu}`);
    check("mobile: content and card heights follow natural text flow",
      Math.abs(clone.content.h - original.content.h) <= 2 &&
      clone.introText === original.introText &&
      Object.keys(original.cardHeights).every((name) => Math.abs(clone.cardHeights[name] - original.cardHeights[name]) <= 2),
      JSON.stringify({ original: { content: original.content.h, introLength: original.introText?.length, cards: original.cardHeights }, clone: { content: clone.content.h, introLength: clone.introText?.length, cards: clone.cardHeights } }));
    const origOpen = await toggleMenu(origPage);
    const cloneOpen = await toggleMenu(clonePage);
    check("mobile: hamburger reveals the nav in both (runtime sidebar wiring)", origOpen !== "none" && cloneOpen !== "none", `clone=${cloneOpen} original=${origOpen}`);
    const origClosed = await toggleMenu(origPage);
    const cloneClosed = await toggleMenu(clonePage);
    check("mobile: second toggle re-collapses the nav in both", origClosed === "none" && cloneClosed === "none", `clone=${cloneClosed} original=${origClosed}`);
  }
}
console.log("\n[8] page-scoped responsive behavior on the second route");
for (const vp of VIEWPORTS) {
  const original = await measure(origPage, site.base + "/secondary", vp);
  const clone = await measure(clonePage, cloneBase + "/secondary.html", vp);
  check(`${vp.name}: secondary page matches its own sidebar behavior`, clone.sidebar === original.sidebar, `clone=${clone.sidebar} original=${original.sidebar}`);
  check(`${vp.name}: secondary page card order matches`, JSON.stringify(clone.cardOrder) === JSON.stringify(original.cardOrder), `clone=${clone.cardOrder.join(",")} original=${original.cardOrder.join(",")}`);
  check(`${vp.name}: secondary page brand width matches`, Math.abs((clone.brandW || 0) - (original.brandW || 0)) <= 6, `clone=${clone.brandW}px original=${original.brandW}px`);
  check(`${vp.name}: secondary page-body minimum height matches`,
    Math.abs(clone.pageBody.h - original.pageBody.h) <= 2,
    `clone=${clone.pageBody.h}px original=${original.pageBody.h}px`);
  if (vp.name === "tablet") {
    check("tablet: secondary content flex basis and min-width match",
      Math.abs(clone.content.x - original.content.x) <= 2 &&
      Math.abs(clone.content.w - original.content.w) <= 2 &&
      Math.abs(clone.content.h - original.content.h) <= 2 &&
      Object.keys(original.cardHeights).every((name) => Math.abs(clone.cardHeights[name] - original.cardHeights[name]) <= 2) &&
      clone.content.minWidth === "0px",
      JSON.stringify({
        original: { ...original.content, cardHeights: original.cardHeights, introLength: original.introText?.length },
        clone: { ...clone.content, cardHeights: clone.cardHeights, introLength: clone.introText?.length },
      }));
  }
}
check("desktop layout unchanged by the responsive layer", ["sidebar", "menu", "cardOrder"].every((k) => JSON.stringify(results.desktop.clone[k]) === JSON.stringify(results.desktop.original[k])), "");

// ---------- cleanup + summary ----------
await ctx.close();
await browser.close();
await new Promise((r) => cloneSrv.close(r));
await site.close();
console.log(`\n${pass} passed, ${fail} failed`);
fs.writeFileSync(path.join(ROOT, "artifacts", "test-responsive-reconstruction-result.json"), JSON.stringify({
  pass, fail, jobId,
  breakpoints: analysis.breakpoints,
  mobileNav: analysis.mobileNav ? { trigger: analysis.mobileNav.trigger.selector, menu: analysis.mobileNav.menu.selector, band: analysis.mobileNav.band, wiredByRuntime: analysis.mobileNav.wiredByRuntime } : null,
  behavior: results,
  visualCoverage,
}, null, 2));
process.exit(fail ? 1 : 0);
