#!/usr/bin/env node
import { wireObservedStateNavigation } from "../src/reconstruction/state-navigation.js";

let passed = 0;
let failed = 0;

function check(label, condition, detail = "") {
  if (condition) {
    passed++;
    console.log(`  PASS ${label}`);
  } else {
    failed++;
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

const manifestPages = [
  { pageId: "page-001", url: "https://fixture.invalid/", route: "/", domRef: "pages/page-001/dom.json" },
  {
    pageId: "page-001-state-01",
    url: "https://fixture.invalid/#overview",
    route: "/",
    state: "Overview",
    stateOf: "page-001",
    domRef: "pages/page-001-state-01/dom.json",
  },
];
const originalGeneratedPages = [
  { pageId: "page-001", file: "index.html", html: '<button class="cx-5 nav-btn">Overview</button>\n</body>' },
  { pageId: "page-001-state-01", file: "page-001-state-01.html", html: '<button class="cx-5 nav-btn">Overview</button>\n</body>' },
];
const generatedPages = structuredClone(originalGeneratedPages);
const artifactPages = [
  { pageId: "page-001", elements: [{ i: 5, tag: "button", text: "Overview", dataClonerTrigger: null }] },
  { pageId: "page-001-state-01", elements: [{ i: 5, tag: "button", text: "Overview", dataClonerTrigger: null }] },
];
const graph = {
  nodes: [
    { id: "s001", status: "explored", domRef: "pages/page-001/dom.json", url: "https://fixture.invalid/" },
    { id: "s002", status: "in-url", interaction: "Overview", domRef: "pages/page-001-state-01/dom.json", url: "https://fixture.invalid/#overview" },
  ],
  edges: [{
    id: "e001",
    fromStateId: "s001",
    toStateId: "s002",
    trigger: "Overview",
    action: "click",
    expected: "in-app view switch (same URL)",
    success: true,
  }],
};

const wired = wireObservedStateNavigation({ generatedPages, artifactPages, manifestPages, graph });
check("successful graph edge wires a unique captured control on each state page",
  wired.applied && wired.controlsWired === 2 &&
  generatedPages.every((page) => /data-state-target="page-001-state-01\.html"/.test(page.html) && page.html.includes("runtime/state-navigation.js")),
  JSON.stringify(wired));

const unsafeGraph = structuredClone(graph);
unsafeGraph.edges[0].success = false;
const unsafePages = structuredClone(originalGeneratedPages);
const unsafe = wireObservedStateNavigation({
  generatedPages: unsafePages,
  artifactPages,
  manifestPages,
  graph: unsafeGraph,
});
check("failed transitions are never promoted into reconstructed behavior",
  unsafe.controlsWired === 0 && unsafePages.every((page) => !page.html.includes("data-state-target")),
  JSON.stringify(unsafe));

const ambiguousArtifacts = structuredClone(artifactPages);
ambiguousArtifacts[0].elements.push({ i: 6, tag: "a", text: "Overview", dataClonerTrigger: null });
const ambiguousPages = structuredClone(originalGeneratedPages);
const ambiguous = wireObservedStateNavigation({
  generatedPages: ambiguousPages,
  artifactPages: ambiguousArtifacts,
  manifestPages,
  graph,
});
check("duplicate source labels remain unwired and are reported",
  ambiguous.controlsWired === 1 &&
  !ambiguousPages[0].html.includes("data-state-target") &&
  ambiguous.notes.some((note) => /matched 2 available controls/.test(note)),
  JSON.stringify(ambiguous));

const triggerArtifacts = structuredClone(artifactPages);
triggerArtifacts[0].elements[0].dataClonerTrigger = "t7";
const triggerPages = structuredClone(originalGeneratedPages);
triggerPages[0].html = '<button class="cx-5 nav-btn" data-cloner-trigger="t7">Overview</button>\n</body>';
const triggerMatch = wireObservedStateNavigation({
  generatedPages: triggerPages,
  artifactPages: triggerArtifacts,
  manifestPages,
  graph,
});
check("capture-time trigger markers without a replay record can use observed state navigation",
  triggerPages[0].html.includes('data-state-target="page-001-state-01.html"') &&
  triggerPages[1].html.includes('data-state-target="page-001-state-01.html"') &&
  triggerMatch.controlsWired === 2,
  JSON.stringify(triggerMatch));

const replayPages = structuredClone(originalGeneratedPages);
replayPages[0].html = '<button class="cx-5 nav-btn" data-replay-id="r7">Overview</button>\n</body>';
const replayOwned = wireObservedStateNavigation({
  generatedPages: replayPages,
  artifactPages: triggerArtifacts,
  manifestPages,
  graph,
});
check("controls with a generated replay record stay owned by the replay runtime",
  !replayPages[0].html.includes("data-state-target") &&
  replayPages[1].html.includes('data-state-target="page-001-state-01.html"') &&
  replayOwned.controlsWired === 1 &&
  replayOwned.notes.some((note) => /owned by captured replay/.test(note)),
  JSON.stringify(replayOwned));

const activePages = [
  { pageId: "page-001", file: "index.html", html: '<nav class="cx-4"><button class="cx-5 nav-btn active" data-cloner-trigger="t0">Overview</button></nav>\n</body>' },
  { pageId: "page-001-state-01", file: "page-001-state-01.html", html: '<nav class="cx-4"><button class="cx-5 nav-btn" data-cloner-trigger="t0">Overview</button></nav>\n</body>' },
];
const activeArtifacts = [
  { pageId: "page-001", elements: [
    { i: 4, tag: "nav", role: "navigation", parent: null },
    { i: 5, tag: "button", cls: "nav-btn active", text: "Overview", parent: 4, dataClonerTrigger: "t0" },
  ] },
  { pageId: "page-001-state-01", elements: [
    { i: 4, tag: "nav", role: "navigation", parent: null },
    { i: 5, tag: "button", cls: "nav-btn", text: "Overview", parent: 4, dataClonerTrigger: "t0" },
  ] },
];
const activeStatePages = structuredClone(manifestPages);
activeStatePages[0].url = "https://fixture.invalid/";
const activeGraph = { nodes: [], edges: [] };
const activeStateResult = wireObservedStateNavigation({
  generatedPages: activePages,
  artifactPages: activeArtifacts,
  manifestPages: activeStatePages,
  graph: activeGraph,
});
check("captured active nav marker maps the matching state-page control back to its primary view",
  activeStateResult.controlsWired === 1 &&
  activePages[1].html.includes('data-state-target="index.html"') &&
  activeStateResult.links[0]?.evidence === "active navigation marker on primary page",
  JSON.stringify(activeStateResult));

console.log(`\nstate navigation: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
