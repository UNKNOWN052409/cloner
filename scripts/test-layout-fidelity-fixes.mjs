// Unit check: the fixed DOM extractor captures flexWrap + textAlign; the fixed
// buildComponentCss emits position/top-left/flex-wrap/text-align from capture.
import { DOM_EXTRACTOR_SCRIPT } from "../src/intelligence/dom-extractor.js";
import { buildComponentCss, generatePageHtml } from "../src/reconstruction/generation/project-generator.js";
import { analyzeLayout } from "../src/reconstruction/analysis/layout-analyzer.js";
import { capturePerViewportEvidence } from "../src/reconstruction/responsive-analyzer.js";
import { mapResponsiveElementsToSource } from "../src/reconstruction/visual-acceptance.js";
import { launchBrowser } from "../src/browser.js";
import fs from "node:fs";

let fails = 0;
const check = (name, ok, detail = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
};

// 1) extractor captures flexWrap + textAlign on a fixture with both
const html = `<!DOCTYPE html><html><head><style>
  .wrap { display:flex; flex-wrap:wrap; text-align:right; letter-spacing:2px; width:400px; }
  .item { width:250px; height:20px; }
  .header { display:flex; width:390px; align-items:center; }
  .header h1 { width:149.25px; margin:0; font:700 22px Arial; }
  table { border-collapse:collapse; border-spacing:2px; table-layout:fixed; }
</style></head><body><div class="wrap"><div class="item">a</div><div class="item">b</div></div>
  <header class="header"><h1>Meridian Desk</h1></header>
  <table><tr><td>cell</td><td>other</td></tr></table>
  <div><div><div><div><div><div><div><span class="responsive-depth-leaf">deep evidence</span></div></div></div></div></div></div></div>
</body></html>`;
fs.writeFileSync("scripts/_fixture-extractor.html", html);
const b = await launchBrowser({ headless: true });
const p = await b.newPage({ viewport: { width: 800, height: 600 } });
await p.goto("file:///" + process.cwd().replace(/\\/g, "/") + "/scripts/_fixture-extractor.html");
const intel = await p.evaluate(DOM_EXTRACTOR_SCRIPT);
const wrap = intel.elements.find((e) => e.cls === "wrap");
const heading = intel.elements.find((e) => e.tag === "h1");
const table = intel.elements.find((e) => e.tag === "table");
check("extractor captures flexWrap", wrap?.layout?.flexWrap === "wrap", JSON.stringify(wrap?.layout));
check("extractor captures textAlign", wrap?.style?.textAlign === "right", JSON.stringify(wrap?.style));
check("extractor captures letterSpacing", wrap?.style?.letterSpacing === "2px", JSON.stringify(wrap?.style));
check("extractor preserves subpixel element geometry alongside integer rects",
  Number.isFinite(heading?.rectPrecise?.w) &&
  heading.rectPrecise.w > heading.rect.w &&
  heading.rectPrecise.w < heading.rect.w + 1,
  JSON.stringify({ rect: heading?.rect, rectPrecise: heading?.rectPrecise }));
check("extractor captures table collapse, spacing, and layout",
  table?.style?.borderCollapse === "collapse" &&
  table.style.borderSpacing === "2px" &&
  table.style.tableLayout === "fixed",
  JSON.stringify(table?.style));
const sourceTablePath = table?.domPath;
const sourceRowPath = intel.elements.find((e) => e.tag === "tr")?.domPath;
const sourceCellPath = intel.elements.find((e) => e.tag === "td")?.domPath;
check("extractor records distinct stable DOM paths for table, row, and cell",
  [sourceTablePath, sourceRowPath, sourceCellPath].every((value) => typeof value === "string" && value.length > 0) &&
    new Set([sourceTablePath, sourceRowPath, sourceCellPath]).size === 3,
  JSON.stringify([sourceTablePath, sourceRowPath, sourceCellPath]));
const responsiveIdentity = await capturePerViewportEvidence(
  p,
  [{ name: "desktop", width: 800, height: 600 }],
  { waitMs: 0 },
);
const responsiveTableElements = responsiveIdentity[0]?.elements || [];
const deepLeaf = intel.elements.find((element) => element.cls === "responsive-depth-leaf");
check("responsive captures preserve the same DOM paths for table, row, and cell",
  [table, intel.elements.find((e) => e.tag === "tr"), intel.elements.find((e) => e.tag === "td")]
    .every((source) => responsiveTableElements.some((captured) =>
      captured.domPath === source.domPath && captured.tag === source.tag
    )),
  JSON.stringify(responsiveTableElements
    .filter((element) => ["table", "tr", "td"].includes(element.tag))
    .map(({ tag, domPath }) => ({ tag, domPath }))));
check("responsive capture reaches the renderer's supported DOM depth",
  typeof deepLeaf?.domPath === "string" &&
    responsiveTableElements.some((element) =>
      element.domPath === deepLeaf.domPath && element.cls === "responsive-depth-leaf"
    ),
  JSON.stringify({ sourcePath: deepLeaf?.domPath, capturedPaths: responsiveTableElements.filter((element) => element.cls === "responsive-depth-leaf").map((element) => element.domPath) }));
const sourceCell = intel.elements.find((element) => element.tag === "td");
const dynamicCellMapping = mapResponsiveElementsToSource(
  [{ tag: "td", cls: "", id: null, domPath: sourceCellPath, text: "updated quote value" }],
  intel.elements,
);
check("stable DOM-path identity survives dynamic text changes",
  dynamicCellMapping[0]?.i === sourceCell?.i,
  JSON.stringify({ expectedIndex: sourceCell?.i, mappedIndex: dynamicCellMapping[0]?.i }));
const semanticTableHtml = generatePageHtml(
  { url: "http://fixture.test/", pageId: "semantic-table" },
  { children: [{
    tag: "table", cls: "quotes", _elementIndex: 0, children: [
      { tag: "thead", _elementIndex: 1, children: [
        { tag: "tr", _elementIndex: 2, children: [
          { tag: "th", _elementIndex: 3, text: "Symbol", children: [] },
        ] },
      ] },
      { tag: "tbody", _elementIndex: 4, children: [
        { tag: "tr", _elementIndex: 5, children: [
          { tag: "td", _elementIndex: 6, text: "ESZ5", children: [] },
        ] },
      ] },
    ],
  }] },
  { routeFileMap: new Map(), assetByIndex: new Map(), interactionsByIndex: new Map(), streamByIndex: null, hasStreams: false },
);
await p.setContent(semanticTableHtml);
const semanticTableShape = await p.evaluate(() => {
  const table = document.querySelector("table");
  return table ? [...table.children].map((section) =>
    `${section.tagName}:${[...section.children].map((row) =>
      `${row.tagName}:${[...row.children].map((cell) => cell.tagName).join(",")}`
    ).join("|")}`
  ) : [];
});
check("generator preserves the semantic table section and cell elements through browser parsing",
  JSON.stringify(semanticTableShape) === JSON.stringify(["THEAD:TR:TH", "TBODY:TR:TD"]),
  JSON.stringify(semanticTableShape));
const semanticInlineHtml = generatePageHtml(
  { url: "http://fixture.test/", pageId: "semantic-inline" },
  { children: [{ tag: "strong", _elementIndex: 0, text: "Northstar", children: [] }] },
  { routeFileMap: new Map(), assetByIndex: new Map(), interactionsByIndex: new Map(), streamByIndex: null, hasStreams: false },
);
await p.setContent(semanticInlineHtml);
const semanticInlineShape = await p.evaluate(() => ({
  tag: document.querySelector("body > strong")?.tagName || null,
  text: document.querySelector("body > strong")?.textContent || null,
}));
check("generator preserves captured strong emphasis through browser parsing",
  semanticInlineShape.tag === "STRONG" && semanticInlineShape.text === "Northstar",
  JSON.stringify(semanticInlineShape));
await b.close();
fs.rmSync("scripts/_fixture-extractor.html");

// 2) generator emits position + top/left for a fixed element (rect = viewport coords)
const els = [
  { i: 0, tag: "div", cls: "", parent: null, rect: { x: 13, y: 843, w: 44, h: 44 }, layout: { display: "block", position: "fixed" }, style: { backgroundColor: "rgb(1,2,3)" } },
  { i: 3, tag: "div", cls: "", parent: null, rect: { x: 0, y: 0, w: 1440, h: 138 }, layout: { display: "block", position: "relative" }, style: {} },
  { i: 1, tag: "div", cls: "", parent: 3, rect: { x: 150, y: 43, w: 219, h: 65 }, layout: { display: "block", position: "absolute" }, style: {} },
  { i: 2, tag: "div", cls: "", parent: 0, rect: { x: 100, y: 300, w: 1140, h: 200 }, layout: { display: "flex", position: "static", flexDirection: "row", flexWrap: "wrap" }, style: { textAlign: "center" } },
];
const css = buildComponentCss(els, new Map());
check("generator emits position:fixed + viewport top/left", /cx-0 \{[^}]*position:fixed/.test(css) && /cx-0 \{[^}]*left:13px/.test(css) && /cx-0 \{[^}]*top:843px/.test(css), css.split("\n")[0]);
check("generator emits absolute offset relative to positioned ancestor", /cx-1 \{[^}]*position:absolute/.test(css) && /cx-1 \{[^}]*left:150px/.test(css) && /cx-1 \{[^}]*top:43px/.test(css), css.split("\n")[2]);
check("generator emits flex-wrap + text-align from capture", /cx-2 \{[^}]*flex-wrap:wrap/.test(css) && /cx-2 \{[^}]*text-align:center/.test(css), css.split("\n")[3]);
const blockImageCss = buildComponentCss([
  { i: 0, tag: "img", cls: "", parent: null, rect: { x: 0, y: 0, w: 1000, h: 420 }, layout: { display: "block", position: "static" }, style: {} },
], new Map());
check("generator preserves captured block display on an image with an inline browser default",
  /\.cx-0 \{[^}]*display:block/.test(blockImageCss),
  blockImageCss);

const exactFlowWidthCss = buildComponentCss([
  { i: 0, tag: "header", cls: "", parent: null, children: 1, rect: { x: 0, y: 0, w: 390, h: 54 }, layout: { display: "flex", flexDirection: "row" }, style: {} },
  { i: 1, tag: "h1", cls: "", parent: 0, children: 0, text: "Meridian Desk", rect: { x: 66, y: 14, w: 149, h: 26 }, rectPrecise: { x: 66, y: 14, w: 149.25, h: 26 }, layout: { display: "block", position: "static" }, style: { fontSize: "22px" } },
], new Map());
check("generator uses subpixel width for a natural-flow flex text item",
  /\.cx-1 \{[^}]*width:149\.25px/.test(exactFlowWidthCss),
  exactFlowWidthCss.split("\n").find((line) => line.startsWith(".cx-1")) || "");
const tableCss = buildComponentCss([
  { i: 2, tag: "table", cls: "", parent: null, children: 1, rect: { x: 0, y: 0, w: 300, h: 40 }, layout: { display: "table", position: "static" }, style: { borderCollapse: "collapse", borderSpacing: "2px", tableLayout: "fixed" } },
  { i: 3, tag: "th", cls: "", parent: 2, children: 0, text: "Symbol", rect: { x: 0, y: 0, w: 100, h: 20 }, layout: { display: "table-cell", position: "static" }, style: {} },
  { i: 4, tag: "td", cls: "", parent: 2, children: 0, text: "ESZ5", rect: { x: 0, y: 20, w: 100, h: 20 }, layout: { display: "table-cell", position: "static" }, style: {} },
], new Map());
check("generator preserves captured table layout properties",
  /\.cx-2 \{[^}]*border-collapse:collapse;[^}]*border-spacing:2px;[^}]*table-layout:fixed;[^}]*width:300px;[^}]*height:40px/.test(tableCss),
  tableCss);
check("generator preserves measured table header and cell dimensions",
  /\.cx-3 \{[^}]*width:100px;[^}]*height:20px/.test(tableCss) &&
    /\.cx-4 \{[^}]*width:100px;[^}]*height:20px/.test(tableCss),
  tableCss.split("\n").filter((line) => line.startsWith(".cx-3 ") || line.startsWith(".cx-4 ")).join("\n"));
const pageACell = {
  i: 0, tag: "td", cls: "", parent: null, rect: { x: 0, y: 0, w: 100, h: 20 },
  layout: { display: "table-cell", position: "static" }, style: {},
};
const pageBRow = {
  i: 0, tag: "tr", cls: "", parent: null, rect: { x: 0, y: 0, w: 100, h: 20 },
  layout: { display: "table-row", position: "static" }, style: {},
};
const pageAAndB = [pageACell, pageBRow];
const pageOfCollidingElement = new Map([[pageACell, "page-a"], [pageBRow, "page-b"]]);
const collidingIndexLayout = { kind: "row", display: "table-row" };
const collisionCss = buildComponentCss(
  pageAAndB,
  new Map([[0, collidingIndexLayout]]),
  {
    pageOfElement: pageOfCollidingElement,
    layoutByPage: new Map([
      ["page-a", new Map([[0, null]])],
      ["page-b", new Map([[0, collidingIndexLayout]])],
    ]),
    scopeOf: (element) => `body[data-page="${pageOfCollidingElement.get(element)}"] `,
  },
);
check("page-scoped null layout does not borrow another SPA page's colliding index",
  /body\[data-page="page-a"\] \.cx-0 \{[^}]*display:table-cell/.test(collisionCss) &&
    /body\[data-page="page-b"\] \.cx-0 \{[^}]*display:table-row/.test(collisionCss),
  collisionCss);

// 2b) flex/grid containers retain captured height constraints; normal block
// content keeps natural height so it can reflow at narrower viewports.
const flowHeightCss = buildComponentCss([
  { i: 0, tag: "header", cls: "", parent: null, children: 1, rect: { x: 0, y: 0, w: 1440, h: 80 }, layout: { display: "flex", position: "static", flexDirection: "row" }, style: {} },
  { i: 1, tag: "span", cls: "", parent: 0, children: 0, rect: { x: 24, y: 24, w: 150, h: 23 }, layout: { display: "block", position: "static" }, style: {} },
  { i: 2, tag: "section", cls: "", parent: null, children: 1, rect: { x: 0, y: 80, w: 1440, h: 227 }, layout: { display: "block", position: "static" }, style: {} },
  { i: 3, tag: "p", cls: "", parent: 2, children: 0, rect: { x: 24, y: 80, w: 900, h: 54 }, layout: { display: "block", position: "static" }, style: {} },
], new Map());
const headerHeightRule = flowHeightCss.split("\n").find((line) => line.startsWith(".cx-0 "));
const sectionHeightRule = flowHeightCss.split("\n").find((line) => line.startsWith(".cx-2 "));
check("generator preserves captured height on a flex container", /height:80px/.test(headerHeightRule || ""), headerHeightRule);
check("normal block content remains naturally sized", !/height:227px/.test(sectionHeightRule || ""), sectionHeightRule);

// 3) layout-analyzer infers flex-wrap from multi-row children of a flex container
const rowEls = [
  { i: 5, tag: "div", cls: "", parent: null, rect: { x: 150, y: 733, w: 1140, h: 884 }, layout: { display: "flex", position: "static", flexDirection: "row", flexWrap: null, justifyContent: "normal", alignItems: "normal", gap: null, gridTemplateColumns: null } },
  { i: 6, tag: "div", cls: "", parent: 5, rect: { x: 150, y: 733, w: 570, h: 201 }, layout: { display: "block", position: "static" } },
  { i: 7, tag: "div", cls: "", parent: 5, rect: { x: 720, y: 990, w: 570, h: 201 }, layout: { display: "block", position: "static" } },
];
const rectMap = new Map(rowEls.map((e) => [e.i, { x: e.rect.x, y: e.rect.y, width: e.rect.w, height: e.rect.h }]));
const lay = analyzeLayout(rowEls, rectMap)[5];
check("analyzeLayout infers flex-wrap:wrap from 2-row children", lay?.flexWrap === "wrap", JSON.stringify(lay));
check("analyzeLayout passes through captured display", lay?.display === "flex", JSON.stringify(lay));

process.exit(fails ? 1 : 0);
