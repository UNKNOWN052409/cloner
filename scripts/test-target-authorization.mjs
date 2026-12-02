#!/usr/bin/env node
process.env.CLONER_ALLOW_PRIVATE_TARGETS = "1"; // This suite's only browser target is its own loopback fixture.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { applyTargetScopeInstructions, applyTargetScopePolicy, normalizeTargetAuthorization, assertTargetAuthorization, navigationIsInTargetScope, routeIsInTargetScope } from "../src/security/target-authorization.js";
import { runPipelineJob } from "../src/queues/pipeline-job.js";
import { cloneUrl } from "../src/cloneUrl.js";
import { loadConfig } from "../src/config.js";
import { runExplorationJob } from "../src/pipeline/exploration-pipeline.js";
import { isSameOriginRoute } from "../src/exploration/route-discovery.js";
import { authorizeFixtureTarget } from "./lib/target-authorization-fixture.mjs";
import { buildContext, buildResumePlan } from "../src/platform/export-context.js";
import { deleteRecoveryShell, resumeRecoveryJob, saveRecoveryShell } from "../src/platform/session-recovery.js";

let pass = 0;
let fail = 0;
const check = (label, condition, detail = "") => {
  console.log(`${condition ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (condition) pass++;
  else fail++;
};
const throws = (fn, pattern) => {
  try { fn(); return false; } catch (error) { return pattern.test(error.message); }
};

const target = "https://authorized.example.test:8443/catalog?campaign=owned";
const valid = normalizeTargetAuthorization(target, { authorized: true, scope: "single-page" });
check("normalization binds the server record to parsed origin and scope",
  valid.targetOrigin === "https://authorized.example.test:8443" &&
  valid.scope === "single-page" &&
  valid.schemaVersion === 1 &&
  Number.isFinite(Date.parse(valid.acknowledgedAt)));
check("matching attestation passes execution-time validation",
  assertTargetAuthorization(target, valid) === valid);
check("missing acknowledgement is rejected",
  throws(() => normalizeTargetAuthorization(target, null), /explicit target authorization/));
check("false acknowledgement is rejected",
  throws(() => normalizeTargetAuthorization(target, { authorized: false, scope: "full-site" }), /explicit target authorization/));
check("unknown scope is rejected",
  throws(() => normalizeTargetAuthorization(target, { authorized: true, scope: "all-domains" }), /scope must be/));
check("custom scope without instructions is rejected",
  throws(() => normalizeTargetAuthorization(target, { authorized: true, scope: "custom" }), /custom target scope must name route paths/));
check("custom scope with instructions is accepted",
  normalizeTargetAuthorization(target, { authorized: true, scope: "custom" }, { instructions: "Only /catalog" }).scope === "custom");
check("custom scope without a recognized include/exclude clause is rejected",
  throws(() => normalizeTargetAuthorization(target, { authorized: true, scope: "custom" }, { instructions: "Please make it polished" }), /custom target scope must name route paths/));
check("single-page scope becomes a deterministic route-limit instruction without duplication",
  applyTargetScopeInstructions("single-page", "only clone /pricing") === "limit to this page only; do not follow other routes. only clone /pricing" &&
  applyTargetScopeInstructions("single-page", "limit to this page only; do not follow other routes.").match(/limit to this page only/g)?.length === 1);
check("single-page pipeline budget cannot be increased by caller policy",
  applyTargetScopePolicy({ budgets: { maxRoutes: 20, maxInUrlStates: 8 } }, "single-page").budgets.maxRoutes === 1 &&
  applyTargetScopePolicy({ budgets: { maxRoutes: 20 } }, "full-site").budgets.maxRoutes === 20);
check("userinfo and non-HTTP schemes cannot be attested",
  throws(() => normalizeTargetAuthorization("https://user:pass@example.test/", { authorized: true, scope: "full-site" }), /without embedded credentials/) &&
  throws(() => normalizeTargetAuthorization("file:///etc/passwd", { authorized: true, scope: "full-site" }), /HTTP\(S\)/));
check("attestation cannot be replayed against a different origin",
  throws(() => assertTargetAuthorization("https://other.example.test/", valid), /does not match/));
check("same-origin route checks compare parsed origins instead of string prefixes",
  isSameOriginRoute("https://example.test/", "https://example.test/catalog") &&
  !isSameOriginRoute("https://example.test/", "https://example.test.attacker.invalid/catalog") &&
  !isSameOriginRoute("https://example.test/", "https://example.test@attacker.invalid/catalog"));
const customScope = normalizeTargetAuthorization("https://authorized.example.test/pricing", {
  authorized: true,
  scope: "custom",
}, { instructions: "only /pricing; exclude /pricing/internal" });
check("custom target scope extracts include/exclude route prefixes",
  customScope.routes.include.join(",") === "/pricing" &&
  customScope.routes.exclude.join(",") === "/pricing/internal" &&
  assertTargetAuthorization("https://authorized.example.test/pricing", customScope) === customScope &&
  routeIsInTargetScope("https://authorized.example.test/pricing", "https://authorized.example.test/pricing/pro", customScope) &&
  !routeIsInTargetScope("https://authorized.example.test/pricing", "https://authorized.example.test/pricing/internal", customScope) &&
  !routeIsInTargetScope("https://authorized.example.test/pricing", "https://authorized.example.test/account", customScope));
check("custom target scope rejects a source path outside its include list",
  throws(() => normalizeTargetAuthorization("https://authorized.example.test/", {
    authorized: true,
    scope: "custom",
  }, { instructions: "only /pricing" }), /outside the custom target scope/));
check("navigation scope blocks off-origin, custom-excluded, and single-page path changes",
  !navigationIsInTargetScope(target, "https://outside.example.test/catalog", valid) &&
  !navigationIsInTargetScope("https://authorized.example.test/", "https://authorized.example.test/account", {
    ...valid,
    targetOrigin: "https://authorized.example.test",
    scope: "single-page",
  }) &&
  !navigationIsInTargetScope("https://authorized.example.test/pricing", "https://authorized.example.test/pricing/internal", customScope) &&
  navigationIsInTargetScope("https://authorized.example.test/pricing", "https://authorized.example.test/pricing/?tab=annual", customScope));
check("custom target scope rejects traversal route patterns",
  throws(() => normalizeTargetAuthorization("https://authorized.example.test/", {
    authorized: true,
    scope: "custom",
  }, { instructions: "exclude /../admin" }), /route paths/));
check("future-dated persisted attestation is rejected",
  throws(() => assertTargetAuthorization(target, { ...valid, acknowledgedAt: new Date(Date.now() + 120_000).toISOString() }), /timestamp is invalid/));
const incompleteRecoveryState = {
  exploration: { completed: false },
  reconstruction: { completed: false },
  verification: { completed: false },
};
check("recovery cannot advertise a fresh exploration as runnable without valid target authorization",
  buildResumePlan(incompleteRecoveryState, { originalUrl: target }).steps[0]?.runnable === false &&
  buildResumePlan(incompleteRecoveryState, { originalUrl: target, targetAuthorization: valid }).steps[0]?.runnable === true);
check("test helper attests to loopback fixtures it controls",
  authorizeFixtureTarget("POST", "/api/tasks", { url: "http://127.0.0.1:43123/" })?.targetAuthorization?.authorized === true);
check("test helper does not silently attest to public clone targets",
  authorizeFixtureTarget("POST", "/api/tasks", { url: "https://books.toscrape.com/" })?.targetAuthorization === undefined);
check("test helper only attests to HTTP(S) loopback URLs",
  authorizeFixtureTarget("POST", "/api/tasks", { url: "file://localhost/C:/fixture.html" })?.targetAuthorization === undefined &&
  authorizeFixtureTarget("POST", "/api/tasks", { url: "ftp://127.0.0.1/fixture.html" })?.targetAuthorization === undefined);

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-target-auth-"));
try {
  const contextArtifacts = path.join(tempRoot, "context-artifacts");
  fs.mkdirSync(contextArtifacts, { recursive: true });
  fs.writeFileSync(path.join(contextArtifacts, "manifest.json"), JSON.stringify({
    jobId: "auth-context",
    originalUrl: target,
    targetAttestation: valid,
    status: "exploring",
    pages: [],
  }));
  const exportedContext = buildContext({ artifactsDir: contextArtifacts });
  check("export context preserves the normalized target authorization",
    exportedContext.task.targetAuthorization?.targetOrigin === valid.targetOrigin &&
    exportedContext.task.targetAuthorization?.scope === valid.scope &&
    exportedContext.resumePlan.steps.find((step) => step.stage === "exploration")?.runnable === true);

  const recoveryBase = path.join(tempRoot, "recovery-root");
  const recoveryId = "recovery-without-target-auth";
  const recoveryArtifacts = path.join(recoveryBase, "artifacts", recoveryId);
  fs.mkdirSync(recoveryArtifacts, { recursive: true });
  saveRecoveryShell({
    jobId: recoveryId,
    kind: "recovery-shell",
    status: "recoverable",
    url: "http://127.0.0.1:1/not-authorized",
    owner: { userId: "target-auth-test-user", orgId: null },
    artifactsDir: recoveryArtifacts,
    projectDir: recoveryArtifacts + "-project",
    context: { task: { originalUrl: "http://127.0.0.1:1/not-authorized", targetAuthorization: null } },
    history: [],
  }, recoveryBase);
  let recoveryRejected = false;
  try {
    await resumeRecoveryJob({
      jobId: recoveryId,
      identity: { userId: "target-auth-test-user" },
      base: recoveryBase,
    });
  } catch (error) {
    recoveryRejected = error.status === 400 && /target authorization is missing/.test(error.message);
  }
  check("recovery refuses to revisit a source without authorization before URL validation or browser work",
    recoveryRejected && fs.readdirSync(recoveryArtifacts).length === 0);
  deleteRecoveryShell(recoveryId, recoveryBase);

  let pipelineRejected = false;
  try {
    await runPipelineJob({ url: "https://example.test/" }, { jobId: "must-not-start", artifactsRoot: tempRoot });
  } catch (error) {
    pipelineRejected = /target authorization is missing/.test(error.message);
  }
  check("v2 job rejects missing attestation before creating artifacts",
    pipelineRejected && !fs.existsSync(path.join(tempRoot, "must-not-start")));

  let explorationRejected = false;
  try {
    await runExplorationJob({ url: "https://example.test/", artifactsRoot: tempRoot, jobId: "direct-must-not-start" });
  } catch (error) {
    explorationRejected = /target authorization is missing/.test(error.message);
  }
  check("direct exploration utility rejects missing attestation before creating artifacts",
    explorationRejected && !fs.existsSync(path.join(tempRoot, "direct-must-not-start")));

  const unsupportedLegacyScope = normalizeTargetAuthorization("https://authorized.example.test/pricing", {
    authorized: true,
    scope: "custom",
  }, { instructions: "only /pricing" });
  let legacyScopeRejected = false;
  try {
    await cloneUrl(
      "https://authorized.example.test/pricing",
      {},
      path.join(tempRoot, "legacy-custom-scope"),
      { targetAuthorization: unsupportedLegacyScope },
    );
  } catch (error) {
    legacyScopeRejected = /custom target scope is supported by pipeline "v2" only/.test(error.message);
  }
  check("legacy clone entry rejects custom scope before creating output",
    legacyScopeRejected && !fs.existsSync(path.join(tempRoot, "legacy-custom-scope")));

  const visitedPaths = [];
  const fixtureServer = http.createServer((request, response) => {
    visitedPaths.push(new URL(request.url, "http://127.0.0.1").pathname);
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><html><head><title>Scope fixture</title></head><body>
      <nav><a href="/catalog">Catalog</a><a href="/account">Account</a></nav>
      <button type="button" onclick="location.assign('/catalog')">Open catalog</button>
      <main><h1>Local scope fixture</h1><p>One route only.</p></main>
    </body></html>`);
  });
  await new Promise((resolve, reject) => {
    fixtureServer.once("error", reject);
    fixtureServer.listen(0, "127.0.0.1", resolve);
  });
  try {
    const fixtureUrl = `http://127.0.0.1:${fixtureServer.address().port}/`;
    const singlePageResult = await runExplorationJob({
      url: fixtureUrl,
      targetAuthorization: normalizeTargetAuthorization(fixtureUrl, { authorized: true, scope: "single-page" }),
      artifactsRoot: tempRoot,
      jobId: "single-page-direct",
      config: { policy: { budgets: { maxRoutes: 4, maxTotalTimeMs: 45_000 } } },
    });
    check("direct exploration enforces single-page scope despite an expanded caller route budget",
      singlePageResult.manifest.configuration.budgets.maxRoutes === 1 &&
      singlePageResult.manifest.pages.length === 1 &&
      !visitedPaths.some((pathname) => pathname === "/catalog" || pathname === "/account"),
      `effective maxRoutes=${singlePageResult.manifest.configuration.budgets.maxRoutes}; pages=${singlePageResult.manifest.pages.length}; secondary visits=${visitedPaths.filter((pathname) => pathname !== "/").join(",") || "none"}`);

    const legacyVisitStart = visitedPaths.length;
    await cloneUrl(
      fixtureUrl,
      loadConfig({
        model: { provider: "none" },
        crawl: {
          maxPages: 4,
          maxAssets: 5,
          concurrency: 1,
          timeoutMs: 5000,
          viewport: { width: 1280, height: 800 },
          networkIdleMs: 100,
        },
        polish: { enabled: false },
      }),
      path.join(tempRoot, "legacy-single-page"),
      {
        targetAuthorization: normalizeTargetAuthorization(fixtureUrl, { authorized: true, scope: "single-page" }),
        interactions: { max: 4, triggerMax: 8, budgetMs: 8000, waitMs: 100 },
      },
    );
    const legacyVisits = visitedPaths.slice(legacyVisitStart);
    check("legacy clone blocks button-triggered navigation outside single-page scope",
      legacyVisits.length > 0 &&
      !legacyVisits.some((pathname) => pathname === "/catalog" || pathname === "/account"),
      `local requests=${legacyVisits.join(",")}`);
  } finally {
    await new Promise((resolve) => fixtureServer.close(resolve));
  }

  let legacyRejected = false;
  try {
    await cloneUrl("https://example.test/", {}, path.join(tempRoot, "legacy"));
  } catch (error) {
    legacyRejected = /target authorization is missing/.test(error.message);
  }
  check("legacy browser entry rejects missing attestation before filesystem or browser work",
    legacyRejected && !fs.existsSync(path.join(tempRoot, "legacy")));
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

console.log(`\nRESULT: pass=${pass} fail=${fail}`);
if (fail) process.exit(1);
