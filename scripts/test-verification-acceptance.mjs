#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  evaluateInteractionEvidence,
  evaluateVerificationOutcome,
  summarizeFlowMatrix,
} from "../src/reconstruction/verification-acceptance.js";
import { summarizeFidelity } from "../src/reconstruction/visual-acceptance.js";
import { finishFlowMatrixReport } from "../src/reconstruction/verify-flows.js";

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

const passingStages = ["functional", "optimization-completeness", "visual"].map((stage) => ({
  stage,
  passed: true,
  checks: [{ name: `${stage} measured check`, ok: true }],
}));
const passingMatrix = {
  flows: [{
    id: "F01",
    pageId: "page-001",
    page: "index.html",
    cases: [
      { id: "F01-H1", kind: "happy-replay", trigger: "t1", result: "pass", evidence: { detail: "trigger t1 replayed" } },
      { id: "F01-H2", kind: "happy-replay", trigger: "t2", result: "pass", evidence: { detail: "trigger t2 replayed" } },
    ],
  }],
  bugs: [],
  coverage: {
    expectedFlows: 1,
    generatedFlows: 1,
    omittedFlows: 0,
    expectedReplayCases: 2,
    generatedReplayCases: 2,
    omittedReplayCases: 0,
    complete: true,
  },
  reportFile: "reports/flow-matrix.json",
};
const makeManifest = (pageIds, viewportSpecs = [
  { name: "desktop", width: 1440, height: 900, primary: true },
  { name: "tablet", width: 768, height: 1024, primary: false },
  { name: "mobile", width: 390, height: 844, primary: false },
]) => ({
  pages: pageIds.map((pageId) => ({ pageId })),
  configuration: { viewportSpecs },
});
const oneDesktopManifest = makeManifest(["page-001"], [
  { name: "desktop", width: 1440, height: 900, primary: true },
  { name: "mobile", width: 390, height: 844, primary: false },
]);

const noBehaviorRequired = evaluateVerificationOutcome({
  stages: passingStages,
  flowMatrix: passingMatrix,
});
check("all stages and recorded flows passing yields acceptance", noBehaviorRequired.passed === true);

const replayWithoutEvidence = evaluateInteractionEvidence({
  flowMatrix: {
    ...passingMatrix,
    flows: [{
      ...passingMatrix.flows[0],
      cases: passingMatrix.flows[0].cases.map(({ evidence, ...item }) => item),
    }],
  },
});
check("a replay pass without attached evidence cannot satisfy acceptance",
  !replayWithoutEvidence.passed &&
  replayWithoutEvidence.limitations.some((item) => /passing replay case.*evidence/i.test(item)));

const missingFlowCoverage = evaluateInteractionEvidence({
  flowMatrix: {
    flows: [{ cases: [{ kind: "happy-replay", result: "pass" }] }],
    bugs: [],
  },
});
check("passing replay cases without source-coverage accounting block acceptance",
  !missingFlowCoverage.passed &&
  missingFlowCoverage.limitations.some((item) => /source-coverage accounting/.test(item)));

const underreportedSourceCoverage = evaluateInteractionEvidence({
  flowMatrix: {
    ...passingMatrix,
    coverage: {
      expectedFlows: 1,
      generatedFlows: 1,
      omittedFlows: 0,
      expectedReplayCases: 2,
      generatedReplayCases: 2,
      omittedReplayCases: 0,
      complete: true,
    },
  },
  sourceManifest: {
    pages: [
      { pageId: "page-001", records: 2 },
      { pageId: "page-001-state-01", stateOf: "page-001", records: 0 },
    ],
  },
});
check("self-consistent flow counts below the source manifest block acceptance",
  !underreportedSourceCoverage.passed &&
  underreportedSourceCoverage.limitations.some((item) => /below the source manifest record count/.test(item)));

const duplicateSourceReplay = evaluateInteractionEvidence({
  flowMatrix: {
    ...passingMatrix,
    flows: [{
      ...passingMatrix.flows[0],
      cases: [
        { id: "F01-H1", kind: "happy-replay", trigger: "t1", result: "pass", evidence: { detail: "trigger t1 replayed" } },
        { id: "F01-H2", kind: "happy-replay", trigger: "t1", result: "pass", evidence: { detail: "trigger t1 replayed again" } },
      ],
    }],
  },
  sourceManifest: { pages: [{ pageId: "page-001", records: 2 }] },
});
check("repeated trigger identities cannot satisfy source replay counts",
  !duplicateSourceReplay.passed &&
  duplicateSourceReplay.limitations.some((item) => /duplicate source replay identity/.test(item)));

const truncatedFlowMatrix = evaluateInteractionEvidence({
  flowMatrix: {
    ...passingMatrix,
    coverage: {
      expectedFlows: 13,
      generatedFlows: 1,
      omittedFlows: 12,
      expectedReplayCases: 14,
      generatedReplayCases: 2,
      omittedReplayCases: 12,
      complete: false,
    },
  },
});
check("cap-omitted source interactions block acceptance",
  !truncatedFlowMatrix.passed &&
  truncatedFlowMatrix.limitations.some((x) => /omitted.*flow|flow.*omitted/i.test(x)) &&
  truncatedFlowMatrix.limitations.some((x) => /omitted.*replay|replay.*omitted/i.test(x)));

const missingStages = evaluateVerificationOutcome({
  stages: [],
  flowMatrix: passingMatrix,
});
check("an empty stage list cannot satisfy acceptance",
  !missingStages.passed &&
  ["functional", "optimization-completeness", "visual"].every((name) =>
    missingStages.failedStages.some((stage) => stage.startsWith(name))
  ));

const missingOptimization = evaluateVerificationOutcome({
  stages: passingStages.filter((stage) => stage.stage !== "optimization-completeness"),
  flowMatrix: passingMatrix,
});
check("a missing required optimization/completeness stage blocks acceptance",
  !missingOptimization.passed &&
  missingOptimization.failedStages.some((stage) => stage.startsWith("optimization-completeness")));

const failedFlow = evaluateVerificationOutcome({
  stages: passingStages,
  flowMatrix: {
    ...passingMatrix,
    flows: [{
      ...passingMatrix.flows[0],
      cases: [
        { id: "F01-H1", kind: "happy-replay", trigger: "t1", result: "pass" },
        { id: "F01-H2", kind: "happy-replay", trigger: "t2", result: "fail" },
      ],
    }],
  },
});
check("a real flow failure blocks acceptance", !failedFlow.passed && failedFlow.interactionEvidence.failures.length === 1);

const unverifiedFlow = evaluateInteractionEvidence({
  flowMatrix: { flows: [{ cases: [{ result: "pass" }, { result: "pending" }] }], bugs: [] },
});
check("pending flow cases are limitations, not passes", !unverifiedFlow.passed && unverifiedFlow.limitations.some((x) => /not completed/.test(x)));

const emptyMatrix = evaluateInteractionEvidence({
  flowMatrix: { flows: [], bugs: [], note: "no replayable interactions" },
});
check("empty flow matrix is an explicit limitation", !emptyMatrix.passed && emptyMatrix.limitations.includes("no replayable interactions"));

const missingMatrix = evaluateInteractionEvidence({});
check("missing flow matrix blocks acceptance", !missingMatrix.passed && missingMatrix.limitations.some((x) => /not produced/.test(x)));

const matrixError = evaluateInteractionEvidence({
  flowMatrix: { flows: [], bugs: [], error: "browser launch failed" },
});
check("flow-matrix execution errors block acceptance", !matrixError.passed && matrixError.limitations.some((x) => /browser launch failed/.test(x)));

const writeError = evaluateInteractionEvidence({
  flowMatrix: { ...passingMatrix, writeError: "reports directory is read-only" },
});
check("unpersisted matrix evidence blocks acceptance", !writeError.passed && writeError.limitations.some((x) => /read-only/.test(x)));

const missingBehavior = evaluateVerificationOutcome({
  stages: passingStages,
  flowMatrix: passingMatrix,
  behaviorRequired: true,
});
check("required but missing behavior report blocks acceptance", !missingBehavior.passed && missingBehavior.interactionEvidence.limitations.some((x) => /behavior verification was not produced/.test(x)));

const failedBehavior = evaluateInteractionEvidence({
  flowMatrix: passingMatrix,
  behaviorRequired: true,
  behaviorReport: { ok: false, checks: [{ id: "dispatch-t1", result: "fail" }], skips: [], notes: [] },
});
check("failed behavior assertions block acceptance", !failedBehavior.passed && failedBehavior.failures.some((x) => /behavior checks failed/.test(x)));

const malformedBehavior = evaluateInteractionEvidence({
  flowMatrix: passingMatrix,
  behaviorRequired: true,
  behaviorReport: { ok: true, checks: [{ id: "store-live", result: "done" }], skips: [], notes: [] },
});
check("unknown behavior-check result cannot satisfy acceptance",
  !malformedBehavior.passed && malformedBehavior.limitations.some((x) => /invalid behavior check/i.test(x)));

const skippedBehavior = evaluateInteractionEvidence({
  flowMatrix: passingMatrix,
  behaviorRequired: true,
  behaviorReport: { ok: false, checks: [{ id: "action-coverage", result: "skip" }], skips: ["t1: assertion budget"], notes: [] },
});
check("skipped behavior assertions remain visible as limitations", !skippedBehavior.passed && skippedBehavior.limitations.some((x) => /skipped/.test(x)));

const visualOnlyBehavior = evaluateVerificationOutcome({
  stages: passingStages,
  flowMatrix: passingMatrix,
  behaviorRequired: true,
  behaviorReport: {
    ok: true,
    checks: [
      { id: "store-contract", result: "skip" },
      { id: "feed-continuation", result: "skip" },
    ],
    skips: [],
    notes: ["visual-only contract"],
  },
});
check("documented visual-only behavior contract can pass honestly", visualOnlyBehavior.passed === true);

const missingVisualCoverage = evaluateVerificationOutcome({
  stages: passingStages,
  flowMatrix: passingMatrix,
  visualRequired: true,
});
check("missing multi-page visual evidence blocks required acceptance",
  !missingVisualCoverage.passed &&
  missingVisualCoverage.visualEvidence.limitations.some((x) => /was not produced/.test(x)));

const partialVisualCoverage = evaluateVerificationOutcome({
  stages: passingStages,
  flowMatrix: passingMatrix,
  visualRequired: true,
  visualCoverage: {
    passed: false,
    expected: 6,
    measured: 5,
    comparisons: [],
    limitations: ["one responsive capture is missing"],
  },
});
check("incomplete page/viewport visual coverage blocks acceptance",
  !partialVisualCoverage.passed && partialVisualCoverage.visualEvidence.measured === 5);

const failedVisualCoverage = evaluateVerificationOutcome({
  stages: passingStages,
  flowMatrix: passingMatrix,
  visualRequired: true,
  visualCoverage: {
    passed: false,
    expected: 6,
    measured: 6,
    comparisons: [{ pageId: "page-002", viewport: "mobile", passed: false }],
    limitations: [],
  },
});
check("a measured visual mismatch blocks acceptance",
  !failedVisualCoverage.passed && failedVisualCoverage.visualEvidence.failures.length === 1);

const falseVisualPass = evaluateVerificationOutcome({
  stages: passingStages,
  flowMatrix: passingMatrix,
  visualRequired: true,
  visualCoverage: {
    passed: true,
    expected: 6,
    measured: 0,
    comparisons: [],
    limitations: [],
  },
});
check("a passing flag cannot override missing visual measurements",
  !falseVisualPass.passed && falseVisualPass.visualEvidence.limitations.length > 0);

const contradictoryVisualPass = evaluateVerificationOutcome({
  stages: passingStages,
  flowMatrix: passingMatrix,
  visualRequired: true,
  visualCoverage: {
    passed: true,
    expected: 1,
    measured: 1,
    comparisons: [{
      pageId: "page-001",
      viewport: "desktop",
      width: 1440,
      height: 900,
      passed: false,
    }],
    limitations: [],
  },
});
check("a passing flag cannot override a failed visual comparison",
  !contradictoryVisualPass.passed && contradictoryVisualPass.visualEvidence.failures.length === 1);

const limitedVisualPass = evaluateVerificationOutcome({
  stages: passingStages,
  flowMatrix: passingMatrix,
  visualRequired: true,
  visualCoverage: {
    passed: true,
    expected: 1,
    measured: 1,
    comparisons: [{
      pageId: "page-001",
      viewport: "desktop",
      width: 1440,
      height: 900,
      passed: true,
    }],
    limitations: ["source capture is incomplete"],
  },
});
check("a passing flag cannot hide visual coverage limitations",
  !limitedVisualPass.passed && limitedVisualPass.visualEvidence.limitations.includes("source capture is incomplete"));

const duplicateVisualIdentity = evaluateVerificationOutcome({
  stages: passingStages,
  flowMatrix: passingMatrix,
  visualRequired: true,
  sourceManifest: makeManifest(["page-001"], [
    { name: "mobile", width: 390, height: 844, primary: true },
    { name: "tablet", width: 768, height: 1024, primary: false },
  ]),
  visualCoverage: {
    passed: true,
    expected: 2,
    measured: 2,
    expectedComparisons: [
      { pageId: "page-001", viewport: "mobile", width: 390, height: 844 },
      { pageId: "page-001", viewport: "tablet", width: 768, height: 1024 },
    ],
    comparisons: [
      { pageId: "page-001", viewport: "mobile", width: 390, height: 844, passed: true },
      { pageId: "page-001", viewport: "mobile", width: 390, height: 844, passed: true },
    ],
    limitations: [],
  },
});
check("duplicate visual comparison identities cannot satisfy route/viewport coverage",
  !duplicateVisualIdentity.passed && duplicateVisualIdentity.visualEvidence.limitations.some((item) => /duplicate/i.test(item)));

const inventedVisualIdentity = evaluateVerificationOutcome({
  stages: passingStages,
  flowMatrix: passingMatrix,
  visualRequired: true,
  sourceManifest: oneDesktopManifest,
  visualCoverage: {
    passed: true,
    expected: 2,
    measured: 2,
    expectedComparisons: [
      { pageId: "invented-page", viewport: "desktop", width: 1440, height: 900 },
      { pageId: "invented-page", viewport: "mobile", width: 390, height: 844 },
    ],
    comparisons: [
      { pageId: "invented-page", viewport: "desktop", width: 1440, height: 900, passed: true },
      { pageId: "invented-page", viewport: "mobile", width: 390, height: 844, passed: true },
    ],
    limitations: [],
  },
});
check("passing invented page/viewport identities cannot replace expected evidence",
  !inventedVisualIdentity.passed && inventedVisualIdentity.visualEvidence.limitations.some((item) => /source manifest/i.test(item)));

const desktop = { pageId: "page-001", viewport: "desktop", width: 1440, height: 900 };
const mobile = { pageId: "page-001", viewport: "mobile", width: 390, height: 844 };
const desktopMobileManifest = makeManifest(["page-001"], [
  { name: "desktop", width: 1440, height: 900, primary: true },
  { name: "mobile", width: 390, height: 844, primary: false },
]);
const coverageFor = (...rows) => ({
  passed: true,
  expected: rows.length,
  measured: rows.length,
  expectedComparisons: rows,
  comparisons: rows.map((row) => ({ ...row, passed: true })),
  limitations: [],
});
const evaluateVisual = (sourceManifest, visualCoverage) => evaluateVerificationOutcome({
  stages: passingStages,
  flowMatrix: passingMatrix,
  visualRequired: true,
  sourceManifest,
  visualCoverage,
});

const omittedRequiredViewport = evaluateVisual(desktopMobileManifest, coverageFor(desktop));
check("matching report counts cannot substitute for a complete manifest-derived viewport set",
  !omittedRequiredViewport.passed && omittedRequiredViewport.visualEvidence.expected === 2);

const wrongDimensions = evaluateVisual(oneDesktopManifest, coverageFor({ ...desktop, width: 768 }, mobile));
check("matching labels do not accept screenshots measured at different dimensions",
  !wrongDimensions.passed && wrongDimensions.visualEvidence.limitations.some((item) => /source manifest/i.test(item)));

const missingExpectedIdentitySet = evaluateVerificationOutcome({
  stages: passingStages,
  flowMatrix: passingMatrix,
  visualRequired: true,
  sourceManifest: oneDesktopManifest,
  visualCoverage: {
    passed: true,
    expected: 1,
    measured: 1,
    comparisons: [{
      pageId: "page-001",
      viewport: "desktop",
      width: 1440,
      height: 900,
      passed: true,
    }],
    limitations: [],
  },
});
check("visual coverage without an expected identity set cannot satisfy acceptance",
  !missingExpectedIdentitySet.passed && missingExpectedIdentitySet.visualEvidence.limitations.some((item) => /expected comparison identities/i.test(item)));

const fidelityDiagnostics = summarizeFidelity({
  screenshotDims: { original: { w: 1440, h: 900 }, clone: { w: 1440, h: 900 } },
  pixel: { diffPct: 1, similarityPct: 99, meanDelta: 1 },
  geometry: {
    matched: 8,
    paired: 10,
    mismatched: 2,
    meanErrorPx: 2,
    maxErrorPx: 4,
    deltas: [{
      i: 3, tag: "article", cls: "card", errorPx: 4,
      dx: 2, dy: -1, dw: 4, dh: 0,
      rect: { x: 20, y: 30, w: 200, h: 120 },
    }],
  },
  pairing: { ambiguous: 0, unresolved: [] },
  typography: { compared: 8, fieldsCompared: 8, mismatchCount: 0 },
  color: { fieldsCompared: 0, mismatchCount: 0 },
  missing: { count: 1, elements: [{ i: 12, tag: "button", cls: "source-control", rect: { x: 8, y: 9, w: 40, h: 20 }, text: "private text" }] },
  extra: { count: 1, elements: [{ i: 24, tag: "aside", cls: "generated-panel", rect: { x: 0, y: 0, w: 80, h: 90 } }] },
}, { pageId: "page-001", file: "index.html", viewport: "desktop", width: 1440, height: 900 });
check("visual comparison reports bounded unmatched-element identities without page text",
  fidelityDiagnostics.missingElements === 1 &&
  fidelityDiagnostics.extraElements === 1 &&
  fidelityDiagnostics.missing[0]?.tag === "button" &&
  fidelityDiagnostics.missing[0]?.cls === "source-control" &&
  fidelityDiagnostics.extra[0]?.tag === "aside" &&
  fidelityDiagnostics.extra[0]?.cls === "generated-panel" &&
  fidelityDiagnostics.geometry.worstDeltas[0]?.sourceRect?.x === 20 &&
  fidelityDiagnostics.geometry.worstDeltas[0]?.cloneRect?.x === 22 &&
  fidelityDiagnostics.geometry.worstDeltas[0]?.cloneRect?.w === 204 &&
  !JSON.stringify(fidelityDiagnostics).includes("private text"));

const validFidelityFixture = {
  screenshotDims: { original: { w: 1440, h: 900 }, clone: { w: 1440, h: 900 } },
  pixel: { diffPct: 1, similarityPct: 99, meanDelta: 1 },
  geometry: { matched: 2, paired: 2, mismatched: 0, meanErrorPx: 0, maxErrorPx: 0, deltas: [
    { i: 0, tag: "main", cls: "", errorPx: 0, dx: 0, dy: 0, dw: 0, dh: 0 },
    { i: 1, tag: "article", cls: "card", errorPx: 0, dx: 0, dy: 0, dw: 0, dh: 0 },
  ] },
  pairing: { ambiguous: 0, unresolved: [] },
  missing: { count: 0, elements: [] },
  extra: { count: 0, elements: [] },
};
const fidelityMeta = { pageId: "page-001", file: "index.html", viewport: "desktop", width: 1440, height: 900 };
const malformedFidelityCases = [
  ["negative pixel difference", { pixel: { diffPct: -1, similarityPct: 101, meanDelta: -1 } }],
  ["non-finite pixel mean", { pixel: { diffPct: 1, similarityPct: 99, meanDelta: Infinity } }],
  ["fractional geometry counter", { geometry: { matched: 2, paired: 1.5, mismatched: 0, meanErrorPx: 0, maxErrorPx: 0 } }],
  ["mismatches exceed paired elements", { geometry: { matched: 2, paired: 1, mismatched: 2, meanErrorPx: 0, maxErrorPx: 0 } }],
  ["impossible geometry error metrics", { geometry: { matched: 2, paired: 2, mismatched: 0, meanErrorPx: 4, maxErrorPx: 2 } }],
  ["inconsistent identity evidence", { pairing: { ambiguous: 0, unresolved: [{ i: 1 }] } }],
  ["negative optional typography count", { typography: { compared: 1, fieldsCompared: 1, mismatchCount: -1 } }],
  ["color mismatches exceed measurements", { color: { fieldsCompared: 1, mismatchCount: 2 } }],
  ["unmatched count disagrees with listed evidence", { missing: { count: 0, elements: [{ i: 1 }] } }],
];
for (const [name, override] of malformedFidelityCases) {
  const candidate = summarizeFidelity({ ...validFidelityFixture, ...override }, fidelityMeta);
  check(`malformed evidence blocks visual acceptance: ${name}`, !candidate.passed);
}
const noOptionalMeasurements = summarizeFidelity(validFidelityFixture, fidelityMeta);
check("valid evidence may omit optional typography and color measurements",
  noOptionalMeasurements.passed && noOptionalMeasurements.checks.typographyPassed && noOptionalMeasurements.checks.colorPassed);

const passingVisualCoverage = evaluateVerificationOutcome({
  stages: passingStages,
  flowMatrix: passingMatrix,
  visualRequired: true,
  sourceManifest: makeManifest(["page-001", "page-002"]),
  visualCoverage: {
    passed: true,
    expected: 6,
    measured: 6,
    expectedComparisons: ["page-001", "page-002"].flatMap((pageId) =>
      ["desktop", "tablet", "mobile"].map((viewport, index) => ({
        pageId,
        viewport,
        width: [1440, 768, 390][index],
        height: [900, 1024, 844][index],
      }))
    ),
    comparisons: ["page-001", "page-002"].flatMap((pageId) =>
      ["desktop", "tablet", "mobile"].map((viewport, index) => ({
        pageId,
        viewport,
        width: [1440, 768, 390][index],
        height: [900, 1024, 844][index],
        passed: true,
      }))
    ),
    limitations: [],
  },
});
check("complete passing multi-page visual evidence can satisfy its gate",
  passingVisualCoverage.passed &&
  passingVisualCoverage.visualEvidence.expected === 6 &&
  passingVisualCoverage.visualEvidence.measured === 6);

const stageFailure = evaluateVerificationOutcome({
  stages: [{ ...passingStages[0], passed: false }, ...passingStages.slice(1)],
  flowMatrix: passingMatrix,
});
check("stage failures continue to block acceptance", !stageFailure.passed && stageFailure.failedStages[0] === "functional");

for (const checks of [undefined, [], { name: "browser check", ok: true }]) {
  const missingStageEvidence = evaluateVerificationOutcome({
    stages: [{ ...passingStages[0], checks }, ...passingStages.slice(1)],
    flowMatrix: passingMatrix,
  });
  check(`passing stage without a populated check list is unverified (${checks === undefined ? "absent" : Array.isArray(checks) ? "empty" : "not a list"})`,
    !missingStageEvidence.passed &&
    missingStageEvidence.unverifiedChecks.some((item) => item.startsWith("functional:")));
}

const contradictoryStage = evaluateVerificationOutcome({
  stages: [
    { ...passingStages[0], checks: [{ name: "clone renders", ok: false, detail: "browser could not render" }] },
    ...passingStages.slice(1),
  ],
  flowMatrix: passingMatrix,
});
check("a failed required check overrides a passing stage flag",
  !contradictoryStage.passed && contradictoryStage.failedStages.includes("functional"));

const malformedStageCheck = evaluateVerificationOutcome({
  stages: [
    { ...passingStages[0], checks: [{ name: "clone renders", ok: "true" }] },
    ...passingStages.slice(1),
  ],
  flowMatrix: passingMatrix,
});
check("a non-boolean required result is unverified",
  !malformedStageCheck.passed && malformedStageCheck.unverifiedChecks.includes("functional: clone renders"));

const advisoryOnlyStage = evaluateVerificationOutcome({
  stages: [
    ...passingStages.slice(0, 2),
    { ...passingStages[2], checks: [{ name: "heatmap", ok: true, gating: false }] },
  ],
  flowMatrix: passingMatrix,
});
check("advisory data alone cannot satisfy a required stage",
  !advisoryOnlyStage.passed && advisoryOnlyStage.unverifiedChecks.some((item) => item.startsWith("visual:")));

const structuralStage = evaluateVerificationOutcome({
  stages: [
    ...passingStages.slice(0, 2),
    { ...passingStages[2], checks: [
      { name: "pixel difference", ok: false, gating: false },
      { name: "dynamic-region structural comparison", ok: true },
      { name: "exact HEX comparison", ok: true },
    ] },
  ],
  flowMatrix: passingMatrix,
});
check("measured structural evidence can carry the existing visual alternative", structuralStage.passed);

const skippedStageCheck = evaluateVerificationOutcome({
  stages: [
    { stage: "functional", passed: true, checks: [{ name: "exhaustive click-everywhere", ok: null, skipped: true, detail: "skipped: unavailable" }] },
    ...passingStages.slice(1),
  ],
  flowMatrix: passingMatrix,
});
check("a neutralized stage check prevents a full acceptance pass",
  !skippedStageCheck.passed && skippedStageCheck.unverifiedChecks.includes("functional: exhaustive click-everywhere"));

const summary = summarizeFlowMatrix({
  flows: [{ cases: [{ result: "pass" }, { result: "pending" }] }],
  bugs: [],
});
check("flow summary counts unverified cases", summary.total === 2 && summary.passed === 1 && summary.unverified === 1);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verification-acceptance-"));
try {
  const failedMatrix = {
    flows: [],
    bugs: [],
    note: "fixture could not build flows",
    error: "synthetic browser launch failure",
  };
  finishFlowMatrixReport(failedMatrix, tmp, tmp);
  const persisted = JSON.parse(fs.readFileSync(path.join(tmp, "reports", "flow-matrix.json"), "utf8"));
  check("flow-matrix report persists execution errors and honest notes",
    persisted.error === failedMatrix.error && persisted.note === failedMatrix.note);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nverification acceptance: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
