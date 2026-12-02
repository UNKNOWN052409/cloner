#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadArtifacts } from "../src/reconstruction/artifact-loader.js";

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-artifact-loader-"));
const artifactDir = path.join(testRoot, "artifacts");
const siblingDir = path.join(testRoot, "artifacts-outside");
const results = [];
const check = (name, condition, detail = "") => {
  results.push(Boolean(condition));
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

try {
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.mkdirSync(siblingDir, { recursive: true });
  fs.writeFileSync(path.join(artifactDir, "manifest.json"), JSON.stringify({
    pages: [
      { pageId: "../../artifacts-outside", url: "https://fixture.invalid/traversal" },
      { pageId: "linked", url: "https://fixture.invalid/symlink" },
    ],
  }));
  fs.writeFileSync(path.join(siblingDir, "dom.json"), JSON.stringify({
    marker: "outside-artifact-data",
    elements: [{ tag: "p", text: "must not be loaded" }],
  }));
  fs.writeFileSync(path.join(siblingDir, "screenshot-viewport.png"), "outside screenshot");
  fs.mkdirSync(path.join(artifactDir, "pages"), { recursive: true });
  fs.symlinkSync(siblingDir, path.join(artifactDir, "pages", "linked"), "junction");
  fs.mkdirSync(path.join(artifactDir, "assets", "images"), { recursive: true });
  fs.writeFileSync(path.join(artifactDir, "assets", "images", "safe.png"), "captured asset");
  fs.writeFileSync(path.join(artifactDir, "assets", "manifest.json"), JSON.stringify({
    capturedFromNetwork: {
      entries: [
        { url: "https://fixture.invalid/outside.png", localPath: "../../artifacts-outside/dom.json" },
        { url: "https://fixture.invalid/junction.png", localPath: "pages/linked/dom.json" },
        { url: "https://fixture.invalid/safe.png", localPath: "assets/images/safe.png" },
      ],
    },
  }));

  const report = loadArtifacts(artifactDir);
  const [linkedPage] = report.pages;
  check(
    "traversal-shaped pageId is rejected before it reaches reconstruction output",
    report.pages.length === 1 &&
      report.malformed.some((entry) => entry.includes("manifest.pages[0]")) &&
      !report.pages.some((page) => page.pageId === "../../artifacts-outside"),
    JSON.stringify({ pages: report.pages.map((page) => page.pageId), malformed: report.malformed }),
  );
  check(
    "artifact symlink cannot read JSON outside the artifact root",
    linkedPage?.dom?.missing === "path-escape",
    JSON.stringify(linkedPage?.dom),
  );
  check(
    "artifact symlink cannot expose a screenshot reference outside the artifact root",
    linkedPage?.screenshotRef === null,
    String(linkedPage?.screenshotRef),
  );
  check(
    "reconstruction receives only captured asset paths confined to the artifact root",
    report.capturedAssets.length === 1 && report.capturedAssets[0].localPath === "assets/images/safe.png",
    JSON.stringify(report.capturedAssets.map((entry) => entry.localPath)),
  );

  const malformedDir = path.join(testRoot, "malformed");
  fs.mkdirSync(malformedDir, { recursive: true });
  fs.writeFileSync(path.join(malformedDir, "manifest.json"), JSON.stringify({
    pages: [null],
    warnings: "not-an-array",
  }));
  fs.mkdirSync(path.join(malformedDir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(malformedDir, "assets", "manifest.json"), JSON.stringify({
    capturedFromNetwork: { entries: "not-an-array" },
  }));
  let malformedReport = null;
  let malformedError = "";
  try {
    malformedReport = loadArtifacts(malformedDir);
  } catch (error) {
    malformedError = String(error?.message || error);
  }
  check(
    "malformed manifest page and warning shapes are reported without crashing the loader",
    Boolean(malformedReport) &&
      malformedReport.malformed.some((entry) => entry.includes("manifest.pages[0]")) &&
      malformedReport.malformed.some((entry) => entry.includes("manifest.warnings")) &&
      malformedReport.malformed.some((entry) => entry.includes("capturedFromNetwork.entries")),
    malformedError || JSON.stringify(malformedReport?.malformed),
  );

  const nullManifestDir = path.join(testRoot, "null-manifest");
  fs.mkdirSync(nullManifestDir, { recursive: true });
  fs.writeFileSync(path.join(nullManifestDir, "manifest.json"), "null");
  const nullManifestReport = loadArtifacts(nullManifestDir);
  check(
    "JSON null is classified as a malformed manifest instead of crashing the loader",
    nullManifestReport.ok === false &&
      nullManifestReport.malformed.some((entry) => entry.includes("manifest.json")),
    JSON.stringify(nullManifestReport),
  );

  const malformedEvidenceDir = path.join(testRoot, "malformed-evidence");
  const malformedPageDir = path.join(malformedEvidenceDir, "pages", "page-001");
  fs.mkdirSync(malformedPageDir, { recursive: true });
  fs.mkdirSync(path.join(malformedEvidenceDir, "graph"), { recursive: true });
  fs.mkdirSync(path.join(malformedEvidenceDir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(malformedEvidenceDir, "manifest.json"), JSON.stringify({
    pages: [{ pageId: "page-001", url: "https://fixture.invalid/" }],
  }));
  fs.writeFileSync(path.join(malformedPageDir, "dom.json"), "null");
  fs.writeFileSync(path.join(malformedPageDir, "styles.json"), JSON.stringify({ elements: "not-an-array" }));
  fs.writeFileSync(path.join(malformedPageDir, "geometry.json"), "[]");
  fs.writeFileSync(path.join(malformedPageDir, "network.json"), JSON.stringify({ entries: "not-an-array" }));
  fs.writeFileSync(path.join(malformedEvidenceDir, "graph", "states.json"), "null");
  fs.writeFileSync(path.join(malformedEvidenceDir, "assets", "manifest.json"), "null");

  let malformedEvidenceReport = null;
  let malformedEvidenceError = "";
  try {
    malformedEvidenceReport = loadArtifacts(malformedEvidenceDir);
  } catch (error) {
    malformedEvidenceError = String(error?.message || error);
  }
  check(
    "malformed page, graph, and asset JSON shapes are reported without crashing",
    Boolean(malformedEvidenceReport) &&
      malformedEvidenceReport.malformed.some((entry) => entry.includes("pages/page-001/dom.json")) &&
      malformedEvidenceReport.malformed.some((entry) => entry.includes("pages/page-001/styles.json")) &&
      malformedEvidenceReport.malformed.some((entry) => entry.includes("pages/page-001/geometry.json")) &&
      malformedEvidenceReport.malformed.some((entry) => entry.includes("pages/page-001/network.json")) &&
      malformedEvidenceReport.malformed.some((entry) => entry.includes("graph/states.json")) &&
      malformedEvidenceReport.malformed.some((entry) => entry.includes("assets/manifest.json")),
    malformedEvidenceError || JSON.stringify(malformedEvidenceReport?.malformed),
  );

  fs.writeFileSync(path.join(malformedEvidenceDir, "graph", "states.json"), JSON.stringify({
    nodes: "not-an-array",
    edges: [],
  }));
  const malformedGraphReport = loadArtifacts(malformedEvidenceDir);
  check(
    "graph node and edge collections are validated before reconstruction consumes them",
    malformedGraphReport.malformed.some((entry) => entry.includes("graph/states.json nodes")) &&
      Array.isArray(malformedGraphReport.graph?.nodes) &&
      Array.isArray(malformedGraphReport.graph?.edges),
    JSON.stringify({ malformed: malformedGraphReport.malformed, graph: malformedGraphReport.graph }),
  );

  fs.writeFileSync(path.join(malformedPageDir, "dom.json"), JSON.stringify({ elements: "not-an-array" }));
  fs.writeFileSync(path.join(malformedPageDir, "styles.json"), JSON.stringify({ elements: [] }));
  fs.writeFileSync(path.join(malformedPageDir, "geometry.json"), JSON.stringify({ containers: [] }));
  fs.writeFileSync(path.join(malformedPageDir, "network.json"), JSON.stringify({ entries: [] }));
  const missingElementsReport = loadArtifacts(malformedEvidenceDir);
  check(
    "DOM without an elements array is not mislabeled as genuinely empty evidence",
    missingElementsReport.malformed.some((entry) => entry.includes("pages/page-001/dom.json elements")) &&
      missingElementsReport.pages[0]?.elements === undefined &&
      missingElementsReport.pages[0]?.emptyEvidence === undefined,
    JSON.stringify({
      malformed: missingElementsReport.malformed,
      elements: missingElementsReport.pages[0]?.elements,
      emptyEvidence: missingElementsReport.pages[0]?.emptyEvidence,
    }),
  );

  fs.writeFileSync(path.join(malformedPageDir, "dom.json"), JSON.stringify({
    elements: [{ i: 0, tag: "div" }],
  }));
  const malformedDomRowsReport = loadArtifacts(malformedEvidenceDir);
  check(
    "DOM rows without the captured rectangle contract are dropped before reconstruction",
    malformedDomRowsReport.malformed.some((entry) => entry.includes("dom.json elements[0]")) &&
      malformedDomRowsReport.pages[0]?.elements === undefined &&
      malformedDomRowsReport.pages[0]?.emptyEvidence === false,
    JSON.stringify({
      malformed: malformedDomRowsReport.malformed,
      elements: malformedDomRowsReport.pages[0]?.elements,
      emptyEvidence: malformedDomRowsReport.pages[0]?.emptyEvidence,
    }),
  );
} finally {
  const tmpRoot = path.resolve(os.tmpdir());
  const resolvedRoot = path.resolve(testRoot);
  if (path.dirname(resolvedRoot) !== tmpRoot || !path.basename(resolvedRoot).startsWith("cloner-artifact-loader-")) {
    throw new Error("refusing to remove artifact-loader test data outside its dedicated temporary directory");
  }
  fs.rmSync(resolvedRoot, { recursive: true, force: true });
}

const passed = results.filter(Boolean).length;
console.log(`\nRESULT: ${passed}/${results.length} artifact-loader path checks passed`);
if (!results.every(Boolean)) process.exitCode = 1;
