import { deriveExpectedVisualComparisons } from "./visual-acceptance.js";

function sameVisualComparisonSet(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  const toMap = (rows) => {
    const map = new Map();
    for (const row of rows) {
      const pageId = typeof row?.pageId === "string" ? row.pageId.trim() : "";
      const viewport = typeof row?.viewport === "string" ? row.viewport.trim() : "";
      if (!pageId || !viewport ||
          !Number.isSafeInteger(row.width) || row.width <= 0 ||
          !Number.isSafeInteger(row.height) || row.height <= 0) {
        return null;
      }
      const identity = JSON.stringify([pageId, viewport]);
      if (map.has(identity)) return null;
      map.set(identity, `${row.width}x${row.height}`);
    }
    return map;
  };
  const leftMap = toMap(left);
  const rightMap = toMap(right);
  if (!leftMap || !rightMap || leftMap.size !== rightMap.size) return false;
  return [...rightMap].every(([identity, dimensions]) => leftMap.get(identity) === dimensions);
}

export function summarizeFlowMatrix(flowMatrix) {
  const flows = Array.isArray(flowMatrix?.flows) ? flowMatrix.flows : [];
  const cases = flows.flatMap((flow) => Array.isArray(flow?.cases) ? flow.cases : []);
  return {
    total: cases.length,
    passed: cases.filter((item) => item?.result === "pass").length,
    failed: cases.filter((item) => item?.result === "fail").length,
    unverified: cases.filter((item) => item?.result !== "pass" && item?.result !== "fail").length,
    bugs: Array.isArray(flowMatrix?.bugs) ? flowMatrix.bugs.length : 0,
    note: flowMatrix?.note || null,
    error: flowMatrix?.error || null,
    writeError: flowMatrix?.writeError || null,
    coverage: flowMatrix?.coverage && typeof flowMatrix.coverage === "object"
      ? flowMatrix.coverage
      : null,
    report: flowMatrix?.reportFile || "reports/flow-matrix.json",
  };
}

function expectedFlowCoverageFromManifest(sourceManifest) {
  const pages = Array.isArray(sourceManifest?.pages) ? sourceManifest.pages : [];
  if (!pages.length || !pages.some((page) => Object.hasOwn(page || {}, "records"))) return null;
  const routePages = pages.filter((page) => page && !page.stateOf);
  if (routePages.some((page) => !Number.isSafeInteger(page.records) || page.records < 0)) {
    return { valid: false };
  }
  const replayableRoutes = routePages.filter((page) => page.records > 0);
  const statePages = pages.filter((page) => page?.stateOf);
  return {
    valid: true,
    expectedFlows: replayableRoutes.length + statePages.length,
    expectedReplayCases: replayableRoutes.reduce((total, page) => total + page.records, statePages.length),
  };
}

export function evaluateInteractionEvidence({
  flowMatrix,
  behaviorReport,
  behaviorRequired = false,
  sourceManifest = null,
} = {}) {
  const summary = summarizeFlowMatrix(flowMatrix);
  const failures = [];
  const limitations = [];
  const sourceCoverage = expectedFlowCoverageFromManifest(sourceManifest);
  summary.sourceCoverage = sourceCoverage;

  if (!flowMatrix) {
    limitations.push("flow matrix was not produced");
  } else {
    if (summary.error) limitations.push(`flow matrix execution failed: ${summary.error}`);
    if (summary.writeError) limitations.push(`flow matrix report could not be written: ${summary.writeError}`);
    if (!summary.coverage) {
      limitations.push("flow matrix source-coverage accounting was not produced");
    } else {
      const coverageFields = [
        "expectedFlows",
        "generatedFlows",
        "omittedFlows",
        "expectedReplayCases",
        "generatedReplayCases",
        "omittedReplayCases",
      ];
      const validCoverage = coverageFields.every((field) =>
        Number.isSafeInteger(summary.coverage[field]) && summary.coverage[field] >= 0
      );
      if (!validCoverage) {
        limitations.push("flow matrix source-coverage accounting is malformed");
      } else {
        const replayKinds = new Set(["happy-replay", "state-replay"]);
        const generatedReplayCases = (Array.isArray(flowMatrix.flows) ? flowMatrix.flows : [])
          .flatMap((flow) => Array.isArray(flow?.cases) ? flow.cases : [])
          .filter((item) => replayKinds.has(item?.kind)).length;
        const flowIds = new Set();
        const flowPageIds = new Set();
        const caseIds = new Set();
        const replayIdentities = new Set();
        for (const flow of Array.isArray(flowMatrix.flows) ? flowMatrix.flows : []) {
          const flowId = typeof flow?.id === "string" ? flow.id.trim() : "";
          if (!flowId) {
            limitations.push("a flow is missing its identity");
          } else if (flowIds.has(flowId)) {
            limitations.push(`duplicate flow identity: ${flowId}`);
          }
          if (flowId) flowIds.add(flowId);
          const pageId = typeof flow?.pageId === "string" ? flow.pageId.trim() : "";
          if (pageId && flowPageIds.has(pageId)) {
            limitations.push(`duplicate flow page identity: ${pageId}`);
          }
          if (pageId) flowPageIds.add(pageId);
          const pageIdentity = pageId || (typeof flow?.page === "string" ? flow.page : flowId);
          for (const item of Array.isArray(flow?.cases) ? flow.cases : []) {
            const caseId = typeof item?.id === "string" ? item.id.trim() : "";
            if (!caseId) {
              limitations.push(`a case in flow ${flowId || "(unknown)"} is missing its identity`);
            } else if (caseIds.has(caseId)) {
              limitations.push(`duplicate flow case identity: ${caseId}`);
            }
            if (caseId) caseIds.add(caseId);
            if (!replayKinds.has(item?.kind)) continue;
            const trigger = typeof item.trigger === "string" ? item.trigger.trim() : "";
            const target = typeof item.target === "string" ? item.target.trim() : "";
            if ((item.kind === "happy-replay" && !trigger) ||
                (item.kind === "state-replay" && !trigger && !target)) {
              limitations.push(`replay case ${caseId || "(unknown)"} is missing its source identity`);
              continue;
            }
            const identity = JSON.stringify([pageIdentity, item.kind, trigger, target]);
            if (replayIdentities.has(identity)) {
              limitations.push(`duplicate source replay identity in flow ${flowId || "(unknown)"}`);
            }
            replayIdentities.add(identity);
            const detail = typeof item?.evidence?.detail === "string" ? item.evidence.detail.trim() : "";
            if (item?.result === "pass" && !detail) {
              limitations.push(`passing replay case ${caseId || "(unknown)"} has no attached evidence detail`);
            }
          }
        }
        if (summary.coverage.generatedFlows !== (Array.isArray(flowMatrix.flows) ? flowMatrix.flows.length : 0)) {
          limitations.push("flow matrix generated-flow count does not match its flow records");
        }
        if (summary.coverage.generatedReplayCases !== generatedReplayCases) {
          limitations.push("flow matrix generated-replay count does not match its replay cases");
        }
        if (summary.coverage.expectedFlows !== summary.coverage.generatedFlows + summary.coverage.omittedFlows) {
          limitations.push("flow matrix expected-flow accounting is inconsistent");
        }
        if (summary.coverage.expectedReplayCases !== summary.coverage.generatedReplayCases + summary.coverage.omittedReplayCases) {
          limitations.push("flow matrix expected-replay accounting is inconsistent");
        }
        if (sourceCoverage && !sourceCoverage.valid) {
          limitations.push("source manifest interaction record counts are incomplete or malformed");
        } else if (sourceCoverage?.valid) {
          if (summary.coverage.expectedFlows < sourceCoverage.expectedFlows) {
            limitations.push("flow matrix expected-flow count is below the source manifest record count");
          }
          if (summary.coverage.expectedReplayCases < sourceCoverage.expectedReplayCases) {
            limitations.push("flow matrix expected-replay count is below the source manifest record count");
          }
        }
        if (summary.coverage.omittedFlows > 0) {
          limitations.push(`${summary.coverage.omittedFlows} source flow(s) were omitted from replay`);
        }
        if (summary.coverage.omittedReplayCases > 0) {
          limitations.push(`${summary.coverage.omittedReplayCases} source interaction replay case(s) were omitted`);
        }
        const complete = summary.coverage.omittedFlows === 0 && summary.coverage.omittedReplayCases === 0;
        if (summary.coverage.complete !== complete) {
          limitations.push("flow matrix completeness flag disagrees with its omission counts");
        }
      }
    }
    if (summary.total === 0) {
      limitations.push(flowMatrix.note || "no replayable interaction cases were produced");
    } else {
      if (summary.failed) failures.push(`${summary.failed}/${summary.total} flow cases failed`);
      if (summary.unverified) limitations.push(`${summary.unverified}/${summary.total} flow cases were not completed`);
    }
    if (summary.bugs > 0 && summary.failed === 0) {
      limitations.push("flow matrix records bug entries without failed cases");
    }
  }

  if (behaviorRequired) {
    if (!behaviorReport) {
      limitations.push("behavior verification was not produced");
    } else {
      const checks = Array.isArray(behaviorReport.checks) ? behaviorReport.checks : [];
      const behaviorSkips = Array.isArray(behaviorReport.skips) ? behaviorReport.skips : [];
      const invalidChecks = checks.filter((check) =>
        !check ||
        typeof check.id !== "string" ||
        !check.id.trim() ||
        !["pass", "fail", "skip"].includes(check.result)
      );
      if (invalidChecks.length) {
        limitations.push(`${invalidChecks.length} invalid behavior check(s) have a missing ID or unknown result`);
      }
      const failedChecks = checks.filter((check) => check?.result === "fail");
      if (failedChecks.length) failures.push(`${failedChecks.length} behavior checks failed`);
      if (behaviorReport.error) limitations.push(`behavior verification unavailable: ${behaviorReport.error}`);
      if (behaviorSkips.length) limitations.push(`${behaviorSkips.length} behavior assertion(s) were skipped`);
      const missingContract = checks.some((check) => check?.id === "contract" && check.result === "skip");
      if (missingContract) {
        limitations.push("behavior contract is missing");
      }
      const allowedNotApplicable = behaviorReport.ok === true &&
        checks.some((check) => check?.id === "store-contract" && check.result === "skip");
      if (behaviorReport.ok !== true && !failedChecks.length && !behaviorReport.error && !missingContract &&
          !behaviorSkips.length && !allowedNotApplicable) {
        limitations.push("behavior verification did not produce a passing result");
      }
      const allowedSkips = behaviorReport.ok === true
        ? ["feed-continuation", "store-contract"]
        : [];
      const unexpectedSkips = checks.filter((check) =>
        check?.result === "skip" && check.id !== "contract" && !allowedSkips.includes(check.id));
      if (unexpectedSkips.length) limitations.push(`${unexpectedSkips.length} behavior check(s) were not verified`);
      if (checks.length === 0 && !behaviorReport.error) {
        limitations.push("behavior verification produced no checks");
      }
    }
  }

  return {
    passed: failures.length === 0 && limitations.length === 0,
    flowMatrix: summary,
    failures,
    limitations,
  };
}

export function evaluateVerificationOutcome({
  stages = [],
  flowMatrix,
  behaviorReport,
  behaviorRequired = false,
  visualCoverage = null,
  visualRequired = false,
  sourceManifest = null,
} = {}) {
  const stageList = Array.isArray(stages) ? stages : [];
  const requiredStages = ["functional", "optimization-completeness", "visual"];
  const stageCounts = new Map();
  for (const stage of stageList) {
    if (typeof stage?.stage !== "string") continue;
    stageCounts.set(stage.stage, (stageCounts.get(stage.stage) || 0) + 1);
  }
  const failedStages = [];
  const unverifiedChecks = [];
  for (const stage of stageList) {
    const name = stage?.stage || "unknown";
    const checks = Array.isArray(stage?.checks)
      ? stage.checks.filter((check) => check?.gating !== false)
      : [];
    if (stage?.passed !== true || checks.some((check) => check?.ok === false)) {
      failedStages.push(name);
    }
    if (!checks.length) {
      unverifiedChecks.push(`${name}: no required check results`);
      continue;
    }
    for (const check of checks) {
      const checkName = typeof check?.name === "string" ? check.name.trim() : "";
      const hasResult = check?.ok === true || check?.ok === false;
      if (!checkName || !hasResult || check.skipped === true || check.notApplicable === true ||
          /^skipped:/i.test(String(check.detail || "").trim())) {
        unverifiedChecks.push(`${name}: ${checkName || "unnamed check"}`);
      }
    }
  }
  for (const stage of requiredStages) {
    const count = stageCounts.get(stage) || 0;
    if (count === 0) failedStages.push(`${stage} (missing)`);
    else if (count > 1) failedStages.push(`${stage} (duplicated)`);
  }
  const interactionEvidence = evaluateInteractionEvidence({
    flowMatrix,
    behaviorReport,
    behaviorRequired,
    sourceManifest,
  });
  let sourceExpectedComparisons = null;
  if (visualRequired) {
    try {
      sourceExpectedComparisons = deriveExpectedVisualComparisons(sourceManifest);
    } catch {
      sourceExpectedComparisons = null;
    }
  }
  const comparisons = Array.isArray(visualCoverage?.comparisons) ? visualCoverage.comparisons : [];
  const visualLimitations = Array.isArray(visualCoverage?.limitations)
    ? [...visualCoverage.limitations]
    : [];
  const visualFailures = comparisons.filter((comparison) => comparison?.passed !== true);
  const visualEvidence = {
    required: visualRequired,
    passed: null,
    expected: visualRequired && sourceExpectedComparisons
      ? sourceExpectedComparisons.length
      : Number.isSafeInteger(visualCoverage?.expected) && visualCoverage.expected >= 0
        ? visualCoverage.expected
        : 0,
    measured: Number.isSafeInteger(visualCoverage?.measured) && visualCoverage.measured >= 0
      ? visualCoverage.measured
      : 0,
    limitations: visualLimitations,
    failures: visualFailures,
  };
  if (visualRequired) {
    const addVisualLimitation = (message) => {
      if (!visualEvidence.limitations.includes(message)) visualEvidence.limitations.push(message);
    };
    if (!visualCoverage || typeof visualCoverage !== "object" || Array.isArray(visualCoverage)) {
      addVisualLimitation("multi-page/multi-viewport visual comparison was not produced");
    } else {
      if (!sourceExpectedComparisons) {
        addVisualLimitation("source manifest cannot establish the expected page/viewport comparison set");
      } else if (visualCoverage.expected !== sourceExpectedComparisons.length) {
        addVisualLimitation("reported expected-comparison count does not match the source manifest");
      }
      if (!Number.isSafeInteger(visualCoverage.expected) || visualCoverage.expected <= 0) {
        addVisualLimitation("visual coverage has no valid expected page/viewport comparisons");
      }
      if (!Number.isSafeInteger(visualCoverage.measured) || visualCoverage.measured < 0) {
        addVisualLimitation("visual coverage has an invalid measured-comparison count");
      }
      if (!Array.isArray(visualCoverage.comparisons)) {
        addVisualLimitation("visual comparison records are unavailable");
      } else {
        if (visualCoverage.comparisons.length !== visualCoverage.measured) {
          addVisualLimitation("visual comparison record count does not match the measured count");
        }
        const identities = new Set();
        let identitiesValid = true;
        for (const comparison of visualCoverage.comparisons) {
          const pageId = typeof comparison?.pageId === "string" ? comparison.pageId.trim() : "";
          const viewport = typeof comparison?.viewport === "string" ? comparison.viewport.trim() : "";
          if (!pageId || !viewport) {
            addVisualLimitation("a visual comparison is missing its page or viewport identity");
            identitiesValid = false;
            continue;
          }
          const identity = JSON.stringify([pageId, viewport]);
          if (identities.has(identity)) {
            addVisualLimitation(`duplicate visual comparison identity: ${pageId}/${viewport}`);
            identitiesValid = false;
          }
          identities.add(identity);
          if (!Number.isSafeInteger(comparison.width) || comparison.width <= 0 ||
              !Number.isSafeInteger(comparison.height) || comparison.height <= 0) {
            addVisualLimitation(`visual comparison has invalid dimensions: ${pageId}/${viewport}`);
          }
        }
        const expectedComparisons = visualCoverage.expectedComparisons;
        if (!Array.isArray(expectedComparisons)) {
          addVisualLimitation("expected comparison identities were not reported");
        } else {
          const expectedIdentities = new Set();
          let expectedIdentitiesValid = true;
          for (const comparison of expectedComparisons) {
            const pageId = typeof comparison?.pageId === "string" ? comparison.pageId.trim() : "";
            const viewport = typeof comparison?.viewport === "string" ? comparison.viewport.trim() : "";
            if (!pageId || !viewport) {
              addVisualLimitation("an expected comparison is missing its page or viewport identity");
              expectedIdentitiesValid = false;
              continue;
            }
            const identity = JSON.stringify([pageId, viewport]);
            if (expectedIdentities.has(identity)) {
              addVisualLimitation(`duplicate expected visual comparison identity: ${pageId}/${viewport}`);
              expectedIdentitiesValid = false;
            }
            expectedIdentities.add(identity);
          }
          if (expectedComparisons.length !== visualCoverage.expected) {
            addVisualLimitation("expected comparison identity count does not match the expected count");
          }
          if (
            sourceExpectedComparisons &&
            !sameVisualComparisonSet(expectedComparisons, sourceExpectedComparisons)
          ) {
            addVisualLimitation("reported expected page/viewport set does not match the source manifest");
          }
          if (
            sourceExpectedComparisons &&
            !sameVisualComparisonSet(visualCoverage.comparisons, sourceExpectedComparisons)
          ) {
            addVisualLimitation("measured page/viewport comparisons do not match the source manifest");
          }
          if (
            expectedIdentitiesValid &&
            identitiesValid &&
            (identities.size !== expectedIdentities.size ||
              [...expectedIdentities].some((identity) => !identities.has(identity)))
          ) {
            addVisualLimitation("measured visual comparison identities do not match the expected page/viewport set");
          }
        }
      }
      if (visualCoverage.measured !== visualCoverage.expected) {
        addVisualLimitation(
          `${visualEvidence.measured}/${visualEvidence.expected} expected page/viewport comparisons were measured`
        );
      }
      if (!Array.isArray(visualCoverage.limitations)) {
        addVisualLimitation("visual coverage limitations were not reported as a list");
      }
      if (visualCoverage.passed !== true) {
        addVisualLimitation("visual coverage did not report a passing result");
      }
    }
    visualEvidence.passed =
      visualCoverage?.passed === true &&
      visualEvidence.expected > 0 &&
      visualEvidence.measured === visualEvidence.expected &&
      Array.isArray(visualCoverage?.comparisons) &&
      visualCoverage.comparisons.length === visualEvidence.measured &&
      visualFailures.length === 0 &&
      visualEvidence.limitations.length === 0;
  }
  return {
    passed: failedStages.length === 0 &&
      unverifiedChecks.length === 0 &&
      interactionEvidence.passed &&
      (!visualRequired || visualEvidence.passed),
    failedStages,
    unverifiedChecks,
    interactionEvidence,
    visualEvidence,
  };
}
