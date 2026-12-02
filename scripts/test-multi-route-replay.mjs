#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { launchBrowser } from "../src/browser.js";
import { runFixtureExplorationJob } from "./lib/target-authorization-fixture.mjs";
import { deriveInteractionRecords, reconstructFromArtifacts } from "../src/reconstruction/reconstruction-pipeline.js";
import { runFlowMatrix } from "../src/reconstruction/verify-flows.js";
import { reqUrl, sendHtml, startFixtureServer } from "./fixtures/server.mjs";

// Every route uses the same button label and structure. The third has no
// dialog; a record from a sibling route must not make its button replayable.
const panels = new Map([["/", "Overview detail panel"], ["/reports", "Reports detail panel"], ["/status", null]]);
const fixture = await startFixtureServer({
  handle(req, res) {
    const route = reqUrl(req).pathname;
    if (!panels.has(route)) return sendHtml(res, "not found", 404);
    const panel = panels.get(route);
    sendHtml(res, `<!doctype html><html lang="en"><head><title>Replay fixture</title>
<style>body{font:16px Arial}nav{display:flex;gap:16px}main{padding:24px}
[role=dialog]{position:fixed;left:160px;top:200px;width:280px;padding:24px;background:white;border:2px solid #246}</style>
</head><body><nav aria-label="Routes"><a href="/">Overview</a><a href="/reports">Reports</a><a href="/status">Status</a></nav>
<main><h1>Replay fixture: ${route}</h1><button id="details" type="button">Open details</button>
${panel ? `<section id="panel" role="dialog" aria-label="${panel}" hidden><h2>${panel}</h2><p>Captured detail for this route.</p></section>
<script>document.getElementById("details").addEventListener("click",()=>{document.getElementById("panel").hidden=false})</script>` : ""}
</main></body></html>`);
  },
});
const tempParent = path.resolve(os.tmpdir());
const tempRoot = await fs.mkdtemp(path.join(tempParent, "cloner-route-replay-"));
const savedPrivateTargets = process.env.CLONER_ALLOW_PRIVATE_TARGETS;
process.env.CLONER_ALLOW_PRIVATE_TARGETS = "1";
let browser;
try {
  const { artifactsDir, manifest } = await runFixtureExplorationJob({
    url: fixture.base + "/",
    artifactsRoot: tempRoot,
    config: { policy: { budgets: { maxRoutes: 3, maxStatesPerPage: 2, maxInUrlStates: 0, maxTotalTimeMs: 90_000 } } },
  });
  assert.equal(manifest.status, "completed");
  const byRoute = new Map(manifest.pages.map(({ pageId, url }) => [new URL(url).pathname, pageId]));
  assert.equal(byRoute.size, 3, "all three routes must have been explored");

  const graph = JSON.parse(await fs.readFile(path.join(artifactsDir, "graph", "states.json"), "utf8"));
  const dialogNodes = graph.nodes.filter(({ domRef }) => /^states\/page-\d+\/t\d+\.html$/.test(domRef || ""));
  assert.equal(new Set(dialogNodes.map(({ screenshotRef }) => screenshotRef).filter(Boolean)).size, 2,
    "both routes must keep distinct dialog screenshot evidence");
  for (const { screenshotRef } of dialogNodes) assert.ok((await fs.stat(path.join(artifactsDir, screenshotRef))).size > 1000);

  const { behaviors } = JSON.parse(await fs.readFile(path.join(artifactsDir, "exploration.json"), "utf8"));
  assert.deepEqual(new Set(behaviors.map(({ pageId }) => pageId)), new Set([byRoute.get("/"), byRoute.get("/reports")]),
    "the summary must retain captures from both dialog-bearing routes only");
  const records = deriveInteractionRecords(artifactsDir).filter(({ kind }) => kind === "overlay");
  const overview = records.find(({ pageId }) => pageId === byRoute.get("/"));
  const reports = records.find(({ pageId }) => pageId === byRoute.get("/reports"));
  assert.ok(overview && reports, "a replay record must resolve independently on each route");
  assert.equal(overview.id, reports.id, "fixture deliberately exercises a capture ID reused on two routes");
  assert.match(overview.html, /Overview detail panel/);
  assert.match(reports.html, /Reports detail panel/);
  assert.ok(!records.some(({ pageId }) => pageId === byRoute.get("/status")), "inert controls cannot borrow a sibling's replay record");

  const projectDir = `${artifactsDir}-project`;
  assert.equal((await reconstructFromArtifacts(artifactsDir, { outDir: projectDir })).ok, true);
  browser = await launchBrowser({ headless: true });
  const page = await browser.newPage();
  for (const [file, text] of [["index.html", panels.get("/")], ["reports.html", panels.get("/reports")], ["status.html", null]]) {
    await page.goto(pathToFileURL(path.join(projectDir, file)).href, { waitUntil: "load" });
    const button = page.getByRole("button", { name: "Open details", exact: true });
    await button.click();
    const overlay = page.locator("[data-cloner-overlay]");
    if (text) {
      assert.equal(await overlay.getByRole("heading", { name: text, exact: true }).count(), 1, `${file} must open its own dialog`);
    } else {
      assert.equal(await overlay.count(), 0, "the unrecorded route must not use a sibling's text-signature fallback");
    }
  }
  await browser.close();
  browser = null;

  const matrix = await runFlowMatrix(projectDir, artifactsDir);
  assert.equal(matrix.error, undefined);
  const replayed = matrix.flows.flatMap(({ page: file, cases }) => cases
    .filter(({ kind }) => kind === "happy-replay")
    .map(({ result }) => ({ file, result })));
  assert.deepEqual(replayed, [{ file: "index.html", result: "pass" }, { file: "reports.html", result: "pass" }],
    "flow verification must use only route-local evidence");

  const ambiguousLegacyDir = path.join(tempRoot, "ambiguous-legacy");
  for (const pageId of [byRoute.get("/"), byRoute.get("/reports")]) {
    await fs.mkdir(path.join(ambiguousLegacyDir, "states", pageId), { recursive: true });
    await fs.mkdir(path.join(ambiguousLegacyDir, "pages", pageId), { recursive: true });
    await fs.copyFile(
      path.join(artifactsDir, "states", pageId, `${overview.id}.html`),
      path.join(ambiguousLegacyDir, "states", pageId, `${overview.id}.html`),
    );
    await fs.copyFile(
      path.join(artifactsDir, "pages", pageId, "dom.json"),
      path.join(ambiguousLegacyDir, "pages", pageId, "dom.json"),
    );
  }
  await fs.writeFile(path.join(ambiguousLegacyDir, "exploration.json"), JSON.stringify({
    behaviors: [{ trigger: { id: overview.id, label: "Legacy page-less capture" }, opens: { kind: "overlay" }, childPanels: [] }],
  }));
  assert.equal(deriveInteractionRecords(ambiguousLegacyDir).length, 0,
    "legacy page-less behavior with a repeated trigger ID must remain unassigned");
  console.log("PASS three-route replay: two distinct captured dialogs, two passing replays, one unrecorded route");
} finally {
  if (savedPrivateTargets === undefined) delete process.env.CLONER_ALLOW_PRIVATE_TARGETS;
  else process.env.CLONER_ALLOW_PRIVATE_TARGETS = savedPrivateTargets;
  await browser?.close();
  await fixture.close();
  const resolved = path.resolve(tempRoot);
  if (path.dirname(resolved) !== tempParent || !path.basename(resolved).startsWith("cloner-route-replay-")) {
    throw new Error("refusing to remove an unexpected replay fixture directory");
  }
  await fs.rm(resolved, { recursive: true, force: true });
}
