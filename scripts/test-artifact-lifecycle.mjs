#!/usr/bin/env node
// Artifact lifecycle tests (task 4.0.5) — deterministic, no live external services.
//
//   Part A — per-org artifact roots (artifacts/<orgId>/<jobId>/) + legacy
//            artifacts/<jobId>/ still readable (resolveArtifactPath/exportV2Dir).
//   Part B — retention tiers: env RETENTION_DAYS honored, garbage/zero/negative
//            guarded to 15 (same contract as tasks.js sweepExpired), per-class
//            defaults (temp 1 / failed 7 / deleted 0), expiryFor math.
//   Part C — injectable-clock sweep: create → account → expire → sweep removes
//            ONLY expired org jobs (staged deletion), fresh + pinned kept,
//            legacy untouched, orphans reported; staging leftovers finalized;
//            org orphans removed only under orphanPolicy:"remove".
//   Part D — computeUsage(root) per-org + legacy accounting (4.0.4 quotas).
//   Part E — credential shred preserved: export integrity fail-closed before
//            any removal, post-export shred removes private/ + sensitive names,
//            site assets survive, sweep never resurrects them.
//   Part F — sweep runnable through the clone-queue adapter (memory backend).
//   Part G — PostgreSQL retention bookkeeping against the compose Postgres
//            (docker compose up -d postgres if needed): ONLY migration 014 is
//            applied on top of the pre-existing 001 baseline; SKIPs when the
//            DB is unreachable.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
const skip = (name, detail = "") => console.log(`SKIP  ${name}${detail ? ` — ${detail}` : ""}`);

const watchdog = setTimeout(() => { console.log("FAIL  global timeout (90s)"); process.exit(1); }, 90_000);
watchdog.unref();

// determinism: the machine may carry RETENTION_DAYS — parts C/D/E/F rely on the
// per-class defaults, so neutralize it (Part B manipulates it explicitly; the
// original value is restored at exit).
const PREV_RETENTION = process.env.RETENTION_DAYS;
delete process.env.RETENTION_DAYS;

// isolated artifact base so the repo's real artifacts/ dir is never touched
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-artifacts-"));
const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const DAY = 86_400_000;
const clockAt = (ms) => () => ms;
const lifecycleTestDb =
  process.env.CLONER_TEST_DATABASE === "1" &&
  process.env.PGDATABASE === "cloner_test_artifact_lifecycle";

const {
  artifactPathFor, userArtifactPathFor, legacyArtifactPath, resolveArtifactPath, exportV2Dir,
  createOrgArtifactStore, createArtifactStoreForJob, initializeManagedLegacyArtifactLifecycle, writeLifecycle, readManifest,
  STAGING_DIRNAME, RECOVERY_STAGING_DIRNAME, RETENTION_TIERS, retentionDaysFor, expiryFor, guardedEnvRetentionDays,
  planSweep, sweep, sweepWithDatabase, computeUsage, sha256File, collectV2ArtifactBundles, setV2RetentionForStatus,
  writeIntegrityManifest,
  shredJobCredentials, verifyExportIntegrity, finalizeExportV2, enqueueSweep,
  dbMarkExpired, dbPurgeExpired, dbUsageByOrg,
} = await import("../src/storage/artifact-lifecycle.js");

const { createCloneQueue } = await import("../src/queues/clone-queue.js");
const { createArtifactDeletionRecovery } = await import("../src/platform/artifact-deletion-recovery.js");
const { exportAndFinalizeV2Task } = await import("../src/platform/exporter.js");

// ============ Part A: per-org roots + legacy readability ============
console.log("\n-- Part A: per-org artifact roots + legacy readability --");
{
  const store = createOrgArtifactStore({ base: BASE, orgId: "org-setup", jobId: "job-a1", retentionClass: "temp", clock: clockAt(T0) });
  check("A: store root is artifacts/<orgId>/<jobId>/", store.dir === path.join(BASE, "artifacts", "org-setup", "job-a1"), store.dir);
  check("A: artifact-store subdirs created (pages/states/assets/graph/reports/logs)",
    ["pages", "states", "assets", "graph", "reports", "logs"].every((d) => fs.existsSync(path.join(store.dir, d))));
  store.writeJson("pages/page.json", { url: "http://fixture.local/a" });
  check("A: writeJson lands inside the org-scoped root", fs.existsSync(path.join(store.dir, "pages", "page.json")));

  const m = readManifest(store.dir);
  check("A: manifest carries the lifecycle header (jobId/orgId/createdAt/retentionClass/expiresAt)",
    m?.lifecycle?.jobId === "job-a1" && m?.lifecycle?.orgId === "org-setup" &&
    m?.lifecycle?.retentionClass === "temp" && m?.lifecycle?.lifecycleState === "active" &&
    typeof m?.lifecycle?.expiresAt === "string", JSON.stringify(m?.lifecycle || null));
  check("A: temp class expires 1 day after creation", Date.parse(m.lifecycle.expiresAt) === T0 + DAY,
    `expiresAt=${m.lifecycle.expiresAt}`);

  // legacy path still readable
  const legacyJob = legacyArtifactPath("job-legacy", BASE);
  fs.mkdirSync(legacyJob, { recursive: true });
  fs.writeFileSync(path.join(legacyJob, "manifest.json"), JSON.stringify({ jobId: "job-legacy" }));
  const orgResolved = resolveArtifactPath("job-a1", { orgId: "org-setup", base: BASE });
  const legacyResolved = resolveArtifactPath("job-legacy", {
    orgId: "org-setup",
    allowLegacyFallback: true,
    base: BASE,
  });
  const noScope = resolveArtifactPath("job-legacy", { base: BASE });
  check("A: org-scoped job resolves to the org root (scope=org)", orgResolved.scope === "org" && orgResolved.path === store.dir);
  check("A: unknown-to-org job falls back to the LEGACY root (scope=legacy) — legacy paths still readable",
    legacyResolved.scope === "legacy" && legacyResolved.path === legacyJob);
  check("A: no orgId given → legacy root resolves too", noScope.scope === "legacy");
  check("A: artifactPathFor requires orgId for new jobs", (() => { try { artifactPathFor("", "x"); return false; } catch { return true; } })());
  const pipelineOrgStore = createArtifactStoreForJob({
    artifactsRoot: path.join(BASE, "artifacts"),
    orgId: "org-pipeline",
    jobId: "job-pipeline",
    clock: clockAt(T0),
  });
  check(
    "A: pipeline store selects the organization root and matching lifecycle marker",
    pipelineOrgStore.dir === path.join(BASE, "artifacts", "org-pipeline", "job-pipeline") &&
      pipelineOrgStore.lifecycle.orgId === "org-pipeline" &&
      pipelineOrgStore.lifecycle.managedLegacy !== true,
    JSON.stringify({ dir: pipelineOrgStore.dir, lifecycle: pipelineOrgStore.lifecycle }),
  );
  const pipelineLegacyStore = createArtifactStoreForJob({
    artifactsRoot: path.join(BASE, "artifacts"),
    jobId: "job-personal",
    clock: clockAt(T0),
  });
  check(
    "A: pipeline store preserves the legacy layout and managed marker without an organization",
    pipelineLegacyStore.dir === path.join(BASE, "artifacts", "job-personal") &&
      pipelineLegacyStore.lifecycle.managedLegacy === true,
    pipelineLegacyStore.dir,
  );
  const pipelineUserStore = createArtifactStoreForJob({
    artifactsRoot: path.join(BASE, "artifacts"),
    userId: "user-alpha",
    jobId: "job-user-personal",
    clock: clockAt(T0),
  });
  check(
    "A: authenticated personal jobs use a user-scoped root and matching lifecycle marker",
    pipelineUserStore.dir === userArtifactPathFor("user-alpha", "job-user-personal", BASE) &&
      pipelineUserStore.lifecycle.userId === "user-alpha" &&
      pipelineUserStore.lifecycle.managedUser === true &&
      pipelineUserStore.lifecycle.managedLegacy !== true,
    JSON.stringify({ dir: pipelineUserStore.dir, lifecycle: pipelineUserStore.lifecycle }),
  );
  const otherUserResolution = resolveArtifactPath("job-user-personal", { userId: "user-beta", base: BASE });
  check(
    "A: another user's resolver cannot reach the personal job root",
    otherUserResolution.scope === "none" &&
      otherUserResolution.path === userArtifactPathFor("user-beta", "job-user-personal", BASE),
    JSON.stringify(otherUserResolution),
  );
  const userScopesRoot = path.join(BASE, "artifacts", "users");
  fs.mkdirSync(userScopesRoot, { recursive: true });
  const userAliasPath = path.join(userScopesRoot, "user-alias");
  try {
    fs.symlinkSync(path.join(userScopesRoot, "user-alpha"), userAliasPath, "junction");
    const linkedResolution = resolveArtifactPath("job-user-personal", { userId: "user-alias", base: BASE });
    let linkedCreationRejected = false;
    try {
      createArtifactStoreForJob({
        artifactsRoot: path.join(BASE, "artifacts"),
        userId: "user-alias",
        jobId: "job-through-link",
      });
    } catch {
      linkedCreationRejected = true;
    }
    check(
      "A: personal path resolution and creation reject cross-user directory links",
      linkedResolution.scope === "none" &&
        linkedCreationRejected &&
        !fs.existsSync(path.join(userAliasPath, "job-through-link")),
      JSON.stringify({ linkedScope: linkedResolution.scope, linkedCreationRejected }),
    );
  } catch (error) {
    skip("A: personal directory-link guard", `junction unavailable (${String(error?.message || error).slice(0, 100)})`);
  }
  const legacyWithoutOwnerProof = resolveArtifactPath("job-legacy", { userId: "user-alpha", base: BASE });
  const legacyWithOwnerProof = resolveArtifactPath("job-legacy", {
    userId: "user-alpha",
    allowLegacyFallback: true,
    base: BASE,
  });
  check(
    "A: personal reads require explicit owner proof before resolving the historical shared root",
    legacyWithoutOwnerProof.scope === "none" &&
      legacyWithOwnerProof.scope === "legacy" &&
      legacyWithOwnerProof.path === legacyJob,
  );
  const externalArtifactTarget = path.join(BASE, "outside-artifacts");
  fs.mkdirSync(externalArtifactTarget, { recursive: true });
  fs.writeFileSync(path.join(externalArtifactTarget, "secret.txt"), "outside artifact fixture");
  fs.mkdirSync(path.join(externalArtifactTarget, "job-linked-legacy"), { recursive: true });
  try {
    const linkedLegacyPath = path.join(BASE, "artifacts", "job-linked-legacy");
    const linkedOrgPath = path.join(BASE, "artifacts", "org-linked");
    fs.symlinkSync(externalArtifactTarget, linkedLegacyPath, "junction");
    fs.symlinkSync(externalArtifactTarget, linkedOrgPath, "junction");
    const linkedLegacy = resolveArtifactPath("job-linked-legacy", {
      userId: "user-alpha",
      allowLegacyFallback: true,
      base: BASE,
    });
    const linkedOrg = resolveArtifactPath("job-linked-legacy", {
      orgId: "org-linked",
      base: BASE,
    });
    check(
      "A: owner-authorized legacy and organization resolution reject directory junctions",
      linkedLegacy.scope === "none" &&
        linkedOrg.scope === "none" &&
        linkedLegacy.path === userArtifactPathFor("user-alpha", "job-linked-legacy", BASE) &&
        linkedOrg.path === artifactPathFor("org-linked", "job-linked-legacy", BASE),
      JSON.stringify({ legacyScope: linkedLegacy.scope, orgScope: linkedOrg.scope }),
    );
  } catch (error) {
    skip("A: legacy and organization directory-link guard", `junction unavailable (${String(error?.message || error).slice(0, 100)})`);
  }
  check(
    "A: pipeline store rejects unsafe organization segments before an escaped path is created",
    (() => {
      try {
        createArtifactStoreForJob({
          artifactsRoot: path.join(BASE, "artifacts"),
          orgId: "../escape",
          jobId: "job-unsafe",
        });
        return false;
      } catch {
        return !fs.existsSync(path.join(BASE, "escape"));
      }
    })(),
  );
  check("A: exportV2Dir drop-in resolves org first, legacy second",
    exportV2Dir("job-a1", { orgId: "org-setup", base: BASE }) === store.dir &&
    exportV2Dir("job-legacy", { orgId: "org-setup", allowLegacyFallback: true, base: BASE }) === legacyJob);
}

// ============ Part A2: v2 bundle inventory + lifecycle pairing ============
console.log("\n-- Part A2: v2 bundle inventory and lifecycle pairing --");
{
  const artifactsRoot = path.join(BASE, "artifacts");
  const jobId = "job-inventory";
  const evidenceDir = path.join(artifactsRoot, jobId);
  fs.mkdirSync(path.join(evidenceDir, "pages", "page-001"), { recursive: true });
  initializeManagedLegacyArtifactLifecycle(evidenceDir, { jobId, retentionClass: "completed", clock: clockAt(T0) });
  fs.writeFileSync(path.join(evidenceDir, "pages", "page-001", "screenshot-viewport.png"), "evidence-image");
  fs.writeFileSync(path.join(evidenceDir, "manifest.json"), JSON.stringify(readManifest(evidenceDir)));

  const projectDir = `${evidenceDir}-project`;
  fs.mkdirSync(path.join(projectDir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(projectDir, "index.html"), "<!doctype html>");
  fs.writeFileSync(path.join(projectDir, "assets", "site.css"), "body{}");

  const bundles = collectV2ArtifactBundles({ artifactsDir: evidenceDir, artifactsRoot, jobId });
  check("A2: inventory records evidence and project as separate logical bundles",
    bundles.length === 2 &&
      bundles[0].artifactType === "evidence-bundle" &&
      bundles[1].artifactType === "project-bundle",
    JSON.stringify(bundles));
  check("A2: inventory uses root-relative paths and totals regular-file bytes",
    bundles[0].path === jobId &&
      bundles[1].path === `${jobId}-project` &&
      bundles[0].sizeBytes === Buffer.byteLength("evidence-image") + fs.statSync(path.join(evidenceDir, "manifest.json")).size &&
      bundles[1].sizeBytes === Buffer.byteLength("<!doctype html>") + Buffer.byteLength("body{}"));
  const orgJobId = "job-org-inventory";
  const orgStore = createArtifactStoreForJob({
    artifactsRoot,
    orgId: "org-inventory",
    jobId: orgJobId,
    clock: clockAt(T0),
  });
  orgStore.writeText("evidence.json", "organization evidence");
  const orgProjectDir = `${orgStore.dir}-project`;
  fs.mkdirSync(orgProjectDir, { recursive: true });
  fs.writeFileSync(path.join(orgProjectDir, "index.html"), "<!doctype html>");
  const orgBundles = collectV2ArtifactBundles({
    artifactsDir: orgStore.dir,
    artifactsRoot,
    jobId: orgJobId,
  });
  check(
    "A2: organization inventory accepts the matching org-rooted evidence and project paths",
    orgBundles.length === 2 &&
      orgBundles.some((bundle) => bundle.artifactType === "evidence-bundle" && bundle.path === `org-inventory/${orgJobId}`) &&
      orgBundles.some((bundle) => bundle.artifactType === "project-bundle" && bundle.path === `org-inventory/${orgJobId}-project`),
    JSON.stringify(orgBundles),
  );
  const userJobId = "job-user-inventory";
  const userId = "user-inventory";
  const userStore = createArtifactStoreForJob({
    artifactsRoot,
    userId,
    jobId: userJobId,
    clock: clockAt(T0),
  });
  userStore.writeText("evidence.json", "personal evidence");
  const userProjectDir = `${userStore.dir}-project`;
  fs.mkdirSync(userProjectDir, { recursive: true });
  fs.writeFileSync(path.join(userProjectDir, "index.html"), "<!doctype html>");
  const userBundles = collectV2ArtifactBundles({
    artifactsDir: userStore.dir,
    artifactsRoot,
    jobId: userJobId,
  });
  check(
    "A2: personal inventory accepts matching owner-scoped evidence and project paths",
    userBundles.length === 2 &&
      userBundles.some((bundle) => bundle.artifactType === "evidence-bundle" && bundle.path === `users/${userId}/${userJobId}`) &&
      userBundles.some((bundle) => bundle.artifactType === "project-bundle" && bundle.path === `users/${userId}/${userJobId}-project`),
    JSON.stringify(userBundles),
  );
  const originalCwd = process.cwd();
  let personalExport = null;
  let crossOwnerExportRejected = false;
  try {
    process.chdir(BASE);
    writeIntegrityManifest(userStore.dir);
    personalExport = await exportAndFinalizeV2Task(userJobId, { userId });
    try {
      await exportAndFinalizeV2Task(userJobId, { userId: "user-other" });
    } catch {
      crossOwnerExportRejected = true;
    }
  } finally {
    process.chdir(originalCwd);
  }
  check(
    "A2: personal v2 export resolves only through the matching owner scope",
    personalExport?.size > 0 &&
      fs.existsSync(personalExport.zipPath) &&
      path.dirname(personalExport.zipPath) === userStore.dir &&
      readManifest(userStore.dir)?.lifecycle?.credentialsShreddedAt,
    JSON.stringify(personalExport || null),
  );
  check("A2: another personal owner cannot export the user-scoped job", crossOwnerExportRejected);
  const externalProjectTarget = path.join(BASE, "outside-project-target");
  fs.mkdirSync(externalProjectTarget, { recursive: true });
  fs.writeFileSync(path.join(externalProjectTarget, "private.txt"), "outside project fixture");
  const linkedProjectDir = path.join(userProjectDir, "outside");
  try {
    fs.symlinkSync(externalProjectTarget, linkedProjectDir, "junction");
    let linkedExportRejected = false;
    try {
      await exportAndFinalizeV2Task(userJobId, { userId });
    } catch {
      linkedExportRejected = true;
    }
    check(
      "A2: export rejects a project directory junction before packaging outside files",
      linkedExportRejected &&
        fs.existsSync(personalExport.zipPath) &&
        fs.readFileSync(path.join(externalProjectTarget, "private.txt"), "utf8") === "outside project fixture",
    );
  } catch (error) {
    skip("A2: project export junction guard", `junction unavailable (${String(error?.message || error).slice(0, 100)})`);
  } finally {
    try { fs.rmSync(linkedProjectDir, { recursive: true, force: true }); } catch {}
  }
  const orgManifestPath = path.join(orgStore.dir, "manifest.json");
  const orgManifest = readManifest(orgStore.dir);
  writeLifecycle(orgStore.dir, { orgId: "other-org" });
  let mismatchedOrgRejected = false;
  try {
    collectV2ArtifactBundles({ artifactsDir: orgStore.dir, artifactsRoot, jobId: orgJobId });
  } catch {
    mismatchedOrgRejected = true;
  }
  check("A2: organization inventory rejects a manifest org that differs from its directory", mismatchedOrgRejected);
  fs.writeFileSync(orgManifestPath, JSON.stringify(orgManifest, null, 2));
  const orgDeletedLifecycle = setV2RetentionForStatus(orgStore.dir, "deleted", { clock: clockAt(T0) });
  check(
    "A2: explicit deletion retention accepts a matching organization-scoped lifecycle marker",
    orgDeletedLifecycle?.retentionClass === "deleted" &&
      orgDeletedLifecycle?.orgId === "org-inventory" &&
      orgDeletedLifecycle?.jobId === orgJobId,
    JSON.stringify(orgDeletedLifecycle || null),
  );
  fs.writeFileSync(orgManifestPath, JSON.stringify(orgManifest, null, 2));
  check("A2: failed jobs receive the shorter failed retention tier",
    setV2RetentionForStatus(evidenceDir, "error", { clock: clockAt(T0) })?.retentionClass === "failed" &&
      readManifest(evidenceDir)?.lifecycle?.expiresAt === new Date(T0 + 7 * DAY).toISOString());

  const symlinkTarget = path.join(BASE, "external-inventory-target.txt");
  fs.writeFileSync(symlinkTarget, "outside");
  try {
    fs.symlinkSync(symlinkTarget, path.join(projectDir, "external.txt"), "file");
    let rejected = false;
    try { collectV2ArtifactBundles({ artifactsDir: evidenceDir, artifactsRoot, jobId }); }
    catch { rejected = true; }
    check("A2: inventory rejects symlinks instead of following them", rejected);
  } catch (error) {
    skip("A2: inventory symlink guard", `symlink unavailable (${String(error?.message || error).slice(0, 100)})`);
  }

  const deleteId = "job-user-delete";
  const deleteDir = path.join(artifactsRoot, deleteId);
  fs.mkdirSync(deleteDir, { recursive: true });
  initializeManagedLegacyArtifactLifecycle(deleteDir, { jobId: deleteId, clock: clockAt(T0) });
  const keepId = "job-user-delete-keep";
  const keepDir = path.join(artifactsRoot, keepId);
  fs.mkdirSync(keepDir, { recursive: true });
  initializeManagedLegacyArtifactLifecycle(keepDir, { jobId: keepId, clock: clockAt(T0) });
  fs.mkdirSync(`${deleteDir}-project`, { recursive: true });
  fs.writeFileSync(path.join(`${deleteDir}-project`, "index.html"), "to remove");
  fs.mkdirSync(`${keepDir}-project`, { recursive: true });
  fs.writeFileSync(path.join(`${keepDir}-project`, "index.html"), "to preserve");
  const deletedLifecycle = setV2RetentionForStatus(deleteDir, "deleted", { clock: clockAt(T0) });
  const targetedDeletion = sweep({
    base: BASE,
    clock: clockAt(T0),
    execute: true,
    onlyJobId: deleteId,
    onlyOrgId: null,
  });
  check("A2: explicit task deletion removes its paired evidence/project only",
    deletedLifecycle?.retentionClass === "deleted" &&
      targetedDeletion.executed.some((item) => item.jobId === deleteId) &&
      !fs.existsSync(deleteDir) &&
      !fs.existsSync(`${deleteDir}-project`) &&
      fs.existsSync(keepDir) &&
      fs.existsSync(`${keepDir}-project`));
}

// ============ Part B: retention tiers + env guard ============
console.log("\n-- Part B: retention tiers + RETENTION_DAYS guard --");
{
  const prev = process.env.RETENTION_DAYS;
  try {
    delete process.env.RETENTION_DAYS;
    check("B: per-class defaults with no env — temp=1 failed=7 deleted=0 completed=env-guard",
      retentionDaysFor("temp") === 1 && retentionDaysFor("failed") === 7 && retentionDaysFor("deleted") === 0 && retentionDaysFor("completed") === 15,
      `completed=${retentionDaysFor("completed")}`);
    check("B: guardedEnvRetentionDays falls back to 15 when env unset", guardedEnvRetentionDays() === 15);

    for (const [val, expect] of [["30", 30], ["0", 15], ["-3", 15], ["garbage", 15], ["", 15]]) {
      process.env.RETENTION_DAYS = val;
      check(`B: RETENTION_DAYS="${val}" → ${expect} (guard mirrors tasks.js)`, guardedEnvRetentionDays() === expect, `got ${guardedEnvRetentionDays()}`);
    }

    check("B: explicit call-site days override the env tier", retentionDaysFor("completed", { days: 90 }) === 90);
    check("B: expiryFor math with injected clock (completed → env-guarded 15d with env unset)",
      expiryFor(T0, "completed", { clock: clockAt(T0) }) === new Date(T0 + 15 * DAY).toISOString());
    check("B: expiryFor honors an explicit days override (30d)",
      expiryFor(T0, "completed", { clock: clockAt(T0), days: 30 }) === new Date(T0 + 30 * DAY).toISOString());
    process.env.RETENTION_DAYS = "45";
    check("B: env RETENTION_DAYS=45 flows into expiryFor", Date.parse(expiryFor(T0, "completed", { clock: clockAt(T0) })) === T0 + 45 * DAY);
    check("B: RETENTION_TIERS exposed", JSON.stringify(RETENTION_TIERS) === JSON.stringify({ temp: 1, failed: 7, deleted: 0, completed: null }));
  } finally {
    if (prev === undefined) delete process.env.RETENTION_DAYS; else process.env.RETENTION_DAYS = prev;
  }
}

// ============ Part C: planSweep + staged sweep (injectable clock) ============
console.log("\n-- Part C: sweep removes only expired, legacy untouched (injectable clock) --");
{
  // create: expired org job, fresh org job, pinned expired job, org orphan, legacy dirs
  createOrgArtifactStore({ base: BASE, orgId: "org-alpha", jobId: "job-exp", retentionClass: "temp", clock: clockAt(T0) });
  fs.writeFileSync(path.join(artifactPathFor("org-alpha", "job-exp", BASE), "pages", "page.json"), "{}");
  createOrgArtifactStore({ base: BASE, orgId: "org-alpha", jobId: "job-fresh", retentionClass: "completed", clock: clockAt(T0) });
  const pinned = createOrgArtifactStore({ base: BASE, orgId: "org-alpha", jobId: "job-pin", retentionClass: "temp", clock: clockAt(T0) });
  pinned.pin("legal hold");
  fs.mkdirSync(path.join(BASE, "artifacts", "org-alpha", "orphan-job"), { recursive: true }); // no manifest
  fs.mkdirSync(path.join(BASE, "artifacts", "job-legacy-no-manifest"), { recursive: true });  // legacy orphan
  // legacy manifest-bearing dir that IS expired — must stay untouched by default
  fs.mkdirSync(path.join(BASE, "artifacts", "job-legacy-manifest"), { recursive: true });
  fs.writeFileSync(path.join(BASE, "artifacts", "job-legacy-manifest", "manifest.json"),
    JSON.stringify({ lifecycle: { jobId: "job-legacy-manifest", retentionClass: "temp", lifecycleState: "active", expiresAt: new Date(T0 + DAY).toISOString() } }));
  fs.writeFileSync(path.join(BASE, "artifacts", "job-legacy-manifest", "evidence.txt"), "old evidence");
  const managedLegacyDir = path.join(BASE, "artifacts", "job-managed-legacy");
  fs.mkdirSync(managedLegacyDir, { recursive: true });
  initializeManagedLegacyArtifactLifecycle(managedLegacyDir, {
    jobId: "job-managed-legacy",
    retentionClass: "temp",
    clock: clockAt(T0),
  });
  fs.mkdirSync(path.join(managedLegacyDir, "auth"), { recursive: true });
  fs.writeFileSync(path.join(managedLegacyDir, "auth", "session.json"), "synthetic-session-fixture");
  const managedLegacyProjectDir = `${managedLegacyDir}-project`;
  fs.mkdirSync(managedLegacyProjectDir, { recursive: true });
  fs.writeFileSync(path.join(managedLegacyProjectDir, "index.html"), "synthetic generated project");
  const personalExpired = createArtifactStoreForJob({
    artifactsRoot: path.join(BASE, "artifacts"),
    userId: "user-retention",
    jobId: "job-personal-expired",
    retentionClass: "temp",
    clock: clockAt(T0),
  });
  const personalProjectDir = `${personalExpired.dir}-project`;
  fs.mkdirSync(personalProjectDir, { recursive: true });
  fs.writeFileSync(path.join(personalProjectDir, "index.html"), "personal project");

  const T1 = T0 + 3 * DAY; // expires the temp jobs (incl. Part A's job-a1 — also temp class)
  const plan = planSweep({ base: BASE, clock: clockAt(T1) });
  const alphaExpiredIds = plan.expired.filter((e) => e.orgId === "org-alpha").map((e) => e.jobId).sort();
  check("C: plan marks ONLY job-exp expired among ORG-ALPHA jobs at T0+3d", alphaExpiredIds.join(",") === "job-exp", alphaExpiredIds.join(","));
  check("C: newly managed legacy jobs are expired by their lifecycle metadata",
    plan.expired.some((e) => e.jobId === "job-managed-legacy" && e.scope === "managed-legacy"));
  check("C: legacy manifest-bearing expired dir is KNOWN expired but gated behind allowLegacy",
    plan.expired.some((e) => e.jobId === "job-legacy-manifest" && e.scope === "legacy-manifest"));
  check("C: fresh + pinned kept with reasons",
    plan.kept.some((k) => k.dir.endsWith("job-fresh")) && plan.kept.some((k) => k.dir.endsWith("job-pin") && k.reason.includes("pinned")));
  check("C: orphan detection — org orphan + legacy orphan reported",
    plan.orphans.some((o) => o.scope === "org" && o.dir.endsWith("orphan-job")) &&
    plan.orphans.some((o) => o.scope === "legacy" && o.dir.endsWith("job-legacy-no-manifest")));

  // execute=false → no mutation
  sweep({ base: BASE, clock: clockAt(T1), execute: false });
  check("C: plan-only sweep mutates nothing", fs.existsSync(artifactPathFor("org-alpha", "job-exp", BASE)));

  const res = sweep({ base: BASE, clock: clockAt(T1), execute: true });
  check("C: default sweep removes expired org jobs and managed legacy jobs",
    res.executed.filter((e) => e.scope === "org").map((e) => e.jobId).sort().join(",") === "job-a1,job-exp" &&
    res.executed.some((e) => e.scope === "managed-legacy" && e.jobId === "job-managed-legacy"),
    JSON.stringify(res.executed));
  check(
    "C: default sweep removes an expired personal job and its paired project",
    res.executed.some((item) =>
      item.scope === "user" &&
      item.userId === "user-retention" &&
      item.jobId === "job-personal-expired"
    ) &&
      !fs.existsSync(personalExpired.dir) &&
      !fs.existsSync(personalProjectDir),
    JSON.stringify(res.executed.filter((item) => item.scope === "user")),
  );
  check("C: expired job dir gone", !fs.existsSync(artifactPathFor("org-alpha", "job-exp", BASE)));
  check("C: expired managed legacy job and its session file are gone",
    !fs.existsSync(managedLegacyDir) &&
      !fs.existsSync(path.join(managedLegacyDir, "auth", "session.json")) &&
      !fs.existsSync(managedLegacyProjectDir));
  check("C: default sweep skips the legacy manifest dir and reports it untouched",
    !res.executed.some((e) => e.jobId === "job-legacy-manifest") &&
    res.legacyUntouched.some((d) => d.endsWith("job-legacy-manifest")),
    JSON.stringify(res.legacyUntouched));
  check("C: fresh job, pinned job, legacy dirs and orphans all intact",
    fs.existsSync(artifactPathFor("org-alpha", "job-fresh", BASE)) &&
    fs.existsSync(artifactPathFor("org-alpha", "job-pin", BASE)) &&
    fs.existsSync(path.join(BASE, "artifacts", "job-legacy-manifest", "evidence.txt")) &&
    fs.existsSync(path.join(BASE, "artifacts", "job-legacy-no-manifest")) &&
    fs.existsSync(path.join(BASE, "artifacts", "org-alpha", "orphan-job")));
  check("C: sweep is idempotent (second run executes nothing)",
    sweep({ base: BASE, clock: clockAt(T1), execute: true }).executed.length === 0);

  // interrupted sweep: only a directory with a valid staged-delete marker may
  // be finalized. Unknown staging content is preserved for manual recovery.
  const stageRoot = path.join(BASE, "artifacts", ".lifecycle-staging");
  const leftover = path.join(stageRoot, "job-interrupted.999.123");
  fs.mkdirSync(leftover, { recursive: true });
  fs.writeFileSync(path.join(leftover, "partial.bin"), "synthetic staged job data");
  fs.writeFileSync(path.join(leftover, "manifest.json"), JSON.stringify({
    lifecycle: {
      jobId: "job-interrupted",
      orgId: "org-alpha",
      // Older staged manifests have no stagedDeleteScope; recover the scope
      // only from their existing orgId field.
      lifecycleState: "staged-delete",
      stagedDeleteAt: new Date(T1).toISOString(),
      expiresAt: new Date(T0 + DAY).toISOString(),
      pinned: false,
    },
  }));
  const mismatchedLeftover = path.join(stageRoot, "claimed-job.111.222");
  fs.mkdirSync(mismatchedLeftover, { recursive: true });
  fs.writeFileSync(path.join(mismatchedLeftover, "evidence.txt"), "preserve mismatched lifecycle data");
  fs.writeFileSync(path.join(mismatchedLeftover, "manifest.json"), JSON.stringify({
    lifecycle: {
      jobId: "different-job",
      orgId: "org-alpha",
      lifecycleState: "staged-delete",
      stagedDeleteAt: new Date(T1).toISOString(),
      expiresAt: new Date(T0 + DAY).toISOString(),
      pinned: false,
    },
  }));
  const unownedLeftover = path.join(stageRoot, "unowned-evidence.123.456");
  fs.mkdirSync(unownedLeftover, { recursive: true });
  fs.writeFileSync(path.join(unownedLeftover, "evidence.txt"), "preserve unrecognized staged data");
  const stagingPlan = planSweep({ base: BASE, clock: clockAt(T1) });
  const interruptedProject = path.join(BASE, "artifacts", "org-alpha", "job-interrupted-project");
  fs.mkdirSync(interruptedProject, { recursive: true });
  fs.writeFileSync(path.join(interruptedProject, "index.html"), "project left outside staged evidence");
  check(
    "C: staging plan admits only valid deletion markers and quarantines unknown entries",
    stagingPlan.stagingLeftovers.some((entry) => entry.dir === leftover) &&
      stagingPlan.stagingLeftovers.length === 1 &&
      stagingPlan.stagingLeftovers[0].scope === "org" &&
      stagingPlan.stagingQuarantined?.some((entry) => entry.dir === unownedLeftover) &&
      stagingPlan.stagingQuarantined?.some((entry) => entry.dir === mismatchedLeftover),
    JSON.stringify({
      finalizable: stagingPlan.stagingLeftovers,
      quarantined: stagingPlan.stagingQuarantined || [],
    }),
  );
  const fin = sweep({ base: BASE, clock: clockAt(T1), execute: true });
  check("C: a valid interrupted staged deletion is finalized by the next sweep",
    fin.executed.some((e) => e.stage === "staged-finalized" && e.dir === leftover) &&
      !fs.existsSync(leftover) &&
      !fs.existsSync(interruptedProject),
    JSON.stringify(fin.executed));
  check(
    "C: unknown and mismatched staging content is preserved and reported",
    fs.existsSync(path.join(unownedLeftover, "evidence.txt")) &&
      fs.existsSync(path.join(mismatchedLeftover, "evidence.txt")) &&
      fin.stagingQuarantined?.some((entry) => entry.dir === unownedLeftover) &&
      fin.stagingQuarantined?.some((entry) => entry.dir === mismatchedLeftover),
    JSON.stringify(fin.stagingQuarantined || []),
  );

  // A staging-root link must not redirect a sweep to another directory.
  const redirectedBase = path.join(BASE, "redirected-base");
  const redirectedArtifacts = path.join(redirectedBase, "artifacts");
  const redirectedStageRoot = path.join(redirectedArtifacts, STAGING_DIRNAME);
  const externalStageRoot = path.join(BASE, "external-staging");
  const externalStagedJob = path.join(externalStageRoot, "external-job.1.2");
  fs.mkdirSync(redirectedArtifacts, { recursive: true });
  const redirectedExpired = createOrgArtifactStore({
    base: redirectedBase,
    orgId: "org-alpha",
    jobId: "redirected-expired",
    retentionClass: "temp",
    clock: clockAt(T0),
  });
  fs.mkdirSync(externalStagedJob, { recursive: true });
  fs.writeFileSync(path.join(externalStagedJob, "evidence.txt"), "external evidence");
  fs.writeFileSync(path.join(externalStagedJob, "manifest.json"), JSON.stringify({
    lifecycle: {
      jobId: "external-job",
      orgId: "org-alpha",
      stagedDeleteScope: "org",
      lifecycleState: "staged-delete",
      stagedDeleteAt: new Date(T1).toISOString(),
      expiresAt: new Date(T0 + DAY).toISOString(),
      pinned: false,
    },
  }));
  try {
    fs.symlinkSync(externalStageRoot, redirectedStageRoot, "junction");
    const redirectedPlan = planSweep({ base: redirectedBase, clock: clockAt(T1) });
    const redirectedSweep = sweep({ base: redirectedBase, clock: clockAt(T1), execute: true });
    check(
      "C: staging-root link is quarantined and cannot redirect deletion",
      redirectedPlan.stagingLeftovers.length === 0 &&
        redirectedPlan.stagingQuarantined.some((entry) => entry.dir === redirectedStageRoot) &&
        fs.existsSync(path.join(externalStagedJob, "evidence.txt")) &&
        fs.existsSync(redirectedExpired.dir) &&
        redirectedSweep.executed.length === 0,
      JSON.stringify(redirectedPlan.stagingQuarantined),
    );
  } catch (e) {
    skip("C: staging-root link probe", `junction creation unavailable (${String(e?.message || e).slice(0, 100)})`);
  }

  // orphan removal is explicit and org-only
  const orphanRes = sweep({ base: BASE, clock: clockAt(T1), execute: true, orphanPolicy: "remove" });
  check("C: orphanPolicy=remove removes ORG orphans only, legacy orphan never touched",
    orphanRes.executed.some((e) => e.stage === "orphan-removed" && e.dir.endsWith("orphan-job")) &&
    !fs.existsSync(path.join(BASE, "artifacts", "org-alpha", "orphan-job")) &&
    fs.existsSync(path.join(BASE, "artifacts", "job-legacy-no-manifest")));
  // allowLegacy opt-in sweeps a manifest-bearing legacy dir that is expired
  const legacyRes = sweep({ base: BASE, clock: clockAt(T1), execute: true, allowLegacy: true });
  check("C: allowLegacy opt-in removes the expired manifest-bearing legacy dir",
    legacyRes.executed.some((e) => e.jobId === "job-legacy-manifest") && !fs.existsSync(path.join(BASE, "artifacts", "job-legacy-manifest")));
  check("C: legacy orphan STILL untouched even with allowLegacy",
    fs.existsSync(path.join(BASE, "artifacts", "job-legacy-no-manifest")));
}

// ============ Part D: computeUsage (4.0.4 quotas) ============
console.log("\n-- Part D: computeUsage per-org accounting --");
{
  const recoveryStageBase = path.join(BASE, "recovery-stage-scan");
  const recoveryStageFile = path.join(recoveryStageBase, "artifacts", RECOVERY_STAGING_DIRNAME, "active-import", "payload.bin");
  fs.mkdirSync(path.dirname(recoveryStageFile), { recursive: true });
  fs.writeFileSync(recoveryStageFile, "in-flight import");
  const recoveryStagePlan = planSweep({ base: recoveryStageBase, clock: clockAt(T0) });
  const recoveryStageUsage = computeUsage(path.join(recoveryStageBase, "artifacts"));
  const recoveryStageSweep = sweep({
    base: recoveryStageBase,
    clock: clockAt(T0),
    execute: true,
    orphanPolicy: "remove",
  });
  check(
    "D: recovery staging is counted separately and never treated as a job",
    recoveryStagePlan.orphans.length === 0 &&
      recoveryStagePlan.expired.length === 0 &&
      recoveryStageUsage.recoveryStaging.bytes === Buffer.byteLength("in-flight import") &&
      recoveryStageUsage.recoveryStaging.files === 1 &&
      recoveryStageUsage.bytes === Buffer.byteLength("in-flight import") &&
      recoveryStageUsage.files === 1 &&
      recoveryStageSweep.executed.length === 0 &&
      fs.existsSync(recoveryStageFile),
  );
  fs.rmSync(recoveryStageBase, { recursive: true, force: true });

  const u = computeUsage(path.join(BASE, "artifacts"));
  const orgBytes = Object.values(u.orgs).reduce((s, v) => s + v.bytes, 0);
  const userBytes = Object.values(u.users).reduce((s, v) => s + v.bytes, 0);
  check("D: totals equal org + user + legacy + recovery-staging sums",
    u.bytes > 0 && u.files > 0 &&
      u.bytes === orgBytes + userBytes + u.legacy.bytes + u.recoveryStaging.bytes &&
      u.files ===
        Object.values(u.orgs).reduce((s, v) => s + v.files, 0) +
        Object.values(u.users).reduce((s, v) => s + v.files, 0) +
        u.legacy.files +
        u.recoveryStaging.files,
    `bytes=${u.bytes} orgs=${orgBytes} users=${userBytes} legacy=${u.legacy.bytes} staging=${u.recoveryStaging.bytes}`);
  check("D: org-alpha bucket has the two remaining jobs",
    u.orgs["org-alpha"]?.jobs === 2 && u.orgs["org-alpha"].files > 0, JSON.stringify(u.orgs["org-alpha"] || null));
  check("D: legacy bucket counted (manifest-bearing legacy job was swept; no-manifest orphan remains)",
    u.legacy.files > 0, JSON.stringify(u.legacy));
  check(
    "D: personal usage is separated by owner",
    u.users["user-alpha"]?.jobs === 1 && u.users["user-alpha"].files > 0,
    JSON.stringify(u.users["user-alpha"] || null),
  );
  check("D: computeUsage on a missing root returns zeroed shape", (() => {
    const z = computeUsage(path.join(BASE, "no-such-root"));
    return z.bytes === 0 && z.files === 0 &&
      Object.keys(z.orgs).length === 0 &&
      Object.keys(z.users).length === 0 &&
      z.recoveryStaging.bytes === 0 &&
      z.recoveryStaging.files === 0;
  })());
}

// ============ Part E: credential shred preserved + export integrity ============
console.log("\n-- Part E: shred guarantee + fail-closed export integrity --");
{
  const store = createOrgArtifactStore({ base: BASE, orgId: "org-beta", jobId: "job-shred", retentionClass: "completed", clock: clockAt(T0) });
  const dir = store.dir;
  fs.mkdirSync(path.join(dir, "private"), { recursive: true });
  fs.writeFileSync(path.join(dir, "private", "cookies.json"), "[session cookie placeholders — never real credentials]");
  fs.writeFileSync(path.join(dir, "private", "storage.json"), "{}");
  fs.mkdirSync(path.join(dir, "pages"), { recursive: true });
  fs.writeFileSync(path.join(dir, "pages", "index.html"), "<html>clone</html>");
  fs.writeFileSync(path.join(dir, "assets", "analytics.js"), "console.log(1)"); // site asset — must survive
  fs.writeFileSync(path.join(dir, "session-state.json"), "{}"); // sensitive-named data file

  // fail-closed: integrity failure → NOTHING removed
  let threw = null;
  try { finalizeExportV2({ jobDir: dir, zipPath: path.join(dir, "missing.zip") }); } catch (e) { threw = String(e.message); }
  check("E: missing ZIP → finalizeExportV2 throws, working files preserved",
    threw?.includes("export integrity check failed (missing)") && fs.existsSync(path.join(dir, "private", "cookies.json")),
    threw || "no throw");
  fs.writeFileSync(path.join(dir, "export.zip"), "");
  let threw2 = null;
  try { finalizeExportV2({ jobDir: dir, zipPath: path.join(dir, "export.zip") }); } catch (e) { threw2 = String(e.message); }
  check("E: zero-byte ZIP → fail-closed too (mirrors exporter.js zip validation)",
    threw2?.includes("(empty") && fs.existsSync(path.join(dir, "private", "cookies.json")), threw2 || "no throw");

  // real export → integrity verified THEN shredded
  fs.writeFileSync(path.join(dir, "export.zip"), Buffer.from("PK\x03\x04 fake zip body"));
  const out = finalizeExportV2({ jobDir: dir, zipPath: path.join(dir, "export.zip") });
  check("E: real ZIP passes verifyExportIntegrity with a sha256", out.integrity.ok && /^[a-f0-9]{64}$/.test(out.integrity.sha256));
  check("E: sha256 matches sha256File", out.integrity.sha256 === sha256File(path.join(dir, "export.zip")));
  check("E: post-export shred removed private/ AND the sensitive-named data file",
    !fs.existsSync(path.join(dir, "private")) && !fs.existsSync(path.join(dir, "session-state.json")),
    JSON.stringify(out.shred.removed));
  check("E: clone evidence + site assets survive the shred",
    fs.existsSync(path.join(dir, "pages", "index.html")) && fs.existsSync(path.join(dir, "assets", "analytics.js")));
  check("E: manifest records exportSha256 + credentialsShreddedAt",
    readManifest(dir).lifecycle.exportSha256 === out.integrity.sha256 && typeof readManifest(dir).lifecycle.credentialsShreddedAt === "string");

  // retention sweep afterwards cannot resurrect credentials (they are gone) and
  // does not delete the exported job before its expiry
  const sweepRes = sweep({ base: BASE, clock: clockAt(T0 + DAY), execute: true });
  check("E: sweep after export keeps the fresh exported job and removes nothing sensitive",
    !sweepRes.executed.some((e) => e.jobId === "job-shred") && !fs.existsSync(path.join(dir, "private")));
  // expired sweep of the exported job also never brings credentials back
  sweep({ base: BASE, clock: clockAt(T0 + 60 * DAY), execute: true });
  check("E: after the exported job expires it is swept (and no credential files remain)", !fs.existsSync(dir));
}

// ============ Part F: sweep runnable through the queue adapter ============
console.log("\n-- Part F: sweep via the clone-queue adapter (memory backend) --");
{
  createOrgArtifactStore({ base: BASE, orgId: "org-gamma", jobId: "job-q1", retentionClass: "temp", clock: clockAt(T0) });
  createOrgArtifactStore({ base: BASE, orgId: "org-gamma", jobId: "job-q2", retentionClass: "completed", clock: clockAt(T0) });

  const q = createCloneQueue({ redisUrl: "" });
  await q.ready;
  const statuses = [];
  q.on("status", (e) => statuses.push(e.status));
  const entry = enqueueSweep(q, { base: BASE, clock: clockAt(T0 + 2 * DAY) });
  check("F: enqueueSweep returns a queue entry synchronously (sweepPayload carries the wire contract)",
    typeof entry.tempId === "string" &&
      entry.sweepPayload?.kind === "artifact-sweep" &&
      entry.sweepPayload.execute === true &&
      entry.sweepPayload.syncDatabase === false,
    JSON.stringify(entry.sweepPayload || null));
  await q.whenIdle();
  check("F: sweep job ran to completion through the adapter", entry.status === "completed", `status=${entry.status}`);
  check("F: status trail flowed through the queue (queued → sweeping → swept → completed)",
    statuses.includes("queued") && statuses.includes("sweeping") && statuses.includes("swept") && statuses.includes("completed"),
    statuses.join(" → "));
  check("F: adapter-driven sweep removed only the expired org job",
    !fs.existsSync(artifactPathFor("org-gamma", "job-q1", BASE)) &&
    fs.existsSync(artifactPathFor("org-gamma", "job-q2", BASE)));

  // plan-only sweep through the adapter mutates nothing
  const fresh = createOrgArtifactStore({ base: BASE, orgId: "org-gamma", jobId: "job-q3", retentionClass: "temp", clock: clockAt(T0) });
  const q2 = createCloneQueue({ redisUrl: "" });
  await q2.ready;
  const dry = enqueueSweep(q2, { base: BASE, clock: clockAt(T0 + 2 * DAY), execute: false });
  await q2.whenIdle();
  check("F: execute=false payload → dry-run sweep leaves jobs in place",
    dry.sweepPayload.execute === false && fs.existsSync(fresh.dir));
  await q.close(); await q2.close();
}

// ============ Part F2: owner-scoped durable deletion ============
console.log("\n-- Part F2: owner-scoped durable deletion --");
{
  const sameJobId = "job-owner-delete";
  const ownerStore = createArtifactStoreForJob({
    artifactsRoot: path.join(BASE, "artifacts"),
    userId: "user-delete-a",
    jobId: sameJobId,
  });
  const otherStore = createArtifactStoreForJob({
    artifactsRoot: path.join(BASE, "artifacts"),
    userId: "user-delete-b",
    jobId: sameJobId,
  });
  for (const store of [ownerStore, otherStore]) {
    fs.writeFileSync(path.join(store.dir, "evidence.txt"), store.lifecycle.userId);
    const project = `${store.dir}-project`;
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, "index.html"), store.lifecycle.userId);
  }
  const legacyOwnedDir = path.join(BASE, "artifacts", "job-owner-delete-legacy");
  fs.mkdirSync(legacyOwnedDir, { recursive: true });
  initializeManagedLegacyArtifactLifecycle(legacyOwnedDir, { jobId: "job-owner-delete-legacy" });
  fs.writeFileSync(path.join(legacyOwnedDir, "evidence.txt"), "historical personal job");
  fs.mkdirSync(`${legacyOwnedDir}-project`, { recursive: true });
  fs.writeFileSync(path.join(`${legacyOwnedDir}-project`, "index.html"), "historical project");

  const pendingClaims = [
    {
      taskId: crypto.randomUUID(),
      jobId: sameJobId,
      orgId: null,
      userId: "user-delete-a",
      attempts: 1,
      leaseToken: crypto.randomUUID(),
    },
    {
      taskId: crypto.randomUUID(),
      jobId: "job-owner-delete-legacy",
      orgId: null,
      userId: "user-delete-a",
      attempts: 1,
      leaseToken: crypto.randomUUID(),
    },
  ];
  const completed = new Set();
  const taskRepo = {
    async claimArtifactCleanupJobs() { return pendingClaims.splice(0); },
    async renewArtifactCleanupLease() { return true; },
    async completeArtifactCleanupJob(taskId) { completed.add(taskId); return true; },
    async retryArtifactCleanupJob() { return true; },
  };
  const recovery = createArtifactDeletionRecovery({
    queue: { async getExecutionState() { return "finished"; } },
    taskRepo,
    base: BASE,
  });
  const outcomes = await recovery.runBatch();
  check(
    "F2: durable personal cleanup removes only the database owner’s scoped bundle",
    outcomes.some((outcome) => outcome.jobId === sameJobId && outcome.status === "completed") &&
      !fs.existsSync(ownerStore.dir) &&
      !fs.existsSync(`${ownerStore.dir}-project`) &&
      fs.existsSync(otherStore.dir) &&
      fs.existsSync(`${otherStore.dir}-project`),
    JSON.stringify(outcomes),
  );
  check(
    "F2: owner-linked cleanup can remove a historical managed legacy bundle",
    outcomes.some((outcome) => outcome.jobId === "job-owner-delete-legacy" && outcome.status === "completed") &&
      !fs.existsSync(legacyOwnedDir) &&
      !fs.existsSync(`${legacyOwnedDir}-project`),
    JSON.stringify(outcomes),
  );
  check("F2: successful owner-scoped cleanup completes both durable intents", completed.size === 2);

  // Recovery must inspect the intermediate artifacts/users directory before it
  // reads or changes a lifecycle marker through a junction to another tree.
  const redirectBase = path.join(BASE, "cleanup-junction");
  const redirectArtifacts = path.join(redirectBase, "artifacts");
  const outsideArtifacts = path.join(BASE, "cleanup-junction-target", "artifacts");
  const redirectUserId = "user-delete-junction";
  const redirectJobId = "job-delete-junction";
  const redirectedStore = createArtifactStoreForJob({
    artifactsRoot: outsideArtifacts,
    userId: redirectUserId,
    jobId: redirectJobId,
  });
  fs.writeFileSync(path.join(redirectedStore.dir, "evidence.txt"), "preserve redirected target");
  const redirectedProjectDir = `${redirectedStore.dir}-project`;
  fs.mkdirSync(redirectedProjectDir, { recursive: true });
  fs.writeFileSync(path.join(redirectedProjectDir, "index.html"), "preserve project");
  fs.mkdirSync(redirectArtifacts, { recursive: true });
  const usersJunction = path.join(redirectArtifacts, "users");
  let usersJunctionCreated = false;
  try {
    fs.symlinkSync(path.join(outsideArtifacts, "users"), usersJunction, "junction");
    usersJunctionCreated = true;
  } catch (error) {
    skip("F2: intermediate users-directory junction guard", `junction unavailable (${String(error?.message || error).slice(0, 100)})`);
  }
  if (usersJunctionCreated) {
    const redirectedClaim = {
      taskId: crypto.randomUUID(),
      jobId: redirectJobId,
      orgId: null,
      userId: redirectUserId,
      attempts: 1,
      leaseToken: crypto.randomUUID(),
    };
    const redirectedRepo = {
      async claimArtifactCleanupJobs() { return [redirectedClaim]; },
      async renewArtifactCleanupLease() { return true; },
      async completeArtifactCleanupJob() { return true; },
      async retryArtifactCleanupJob() { return true; },
    };
    const redirectedRecovery = createArtifactDeletionRecovery({
      queue: { async getExecutionState() { return "finished"; } },
      taskRepo: redirectedRepo,
      base: redirectBase,
    });
    const redirectedOutcome = (await redirectedRecovery.runBatch())[0];
    check(
      "F2: cleanup rejects an artifacts/users junction without changing the redirected owner's bundle",
      redirectedOutcome?.reason === "cleanup_failed" &&
        fs.existsSync(redirectedStore.dir) &&
        fs.existsSync(redirectedProjectDir) &&
        readManifest(redirectedStore.dir)?.lifecycle?.lifecycleState === "active",
      JSON.stringify(redirectedOutcome || null),
    );
    try { fs.rmSync(usersJunction, { recursive: true, force: true }); } catch {}
  }
}

// ============ Part G: PostgreSQL retention bookkeeping (disposable test DB) ============
console.log("\n-- Part G: PostgreSQL retention bookkeeping (disposable database) --");
let pgOk = false;
let pgClient = null;
if (!lifecycleTestDb) {
  skip("G: PostgreSQL part", "requires CLONER_TEST_DATABASE=1 and PGDATABASE=cloner_test_artifact_lifecycle");
} else {
  try {
    const { default: pg } = await import("pg");
    pgClient = new pg.Client({
      host: process.env.PGHOST || "127.0.0.1",
      port: Number(process.env.PGPORT || 5433),
      database: process.env.PGDATABASE,
      user: process.env.PGUSER || "cloner",
      password: process.env.PGPASSWORD || "cloner_dev_password",
      connectionTimeoutMillis: 3000,
    });
    await pgClient.connect();
    pgOk = true;
  } catch (e) {
    skip("G: PostgreSQL part", `disposable test database unreachable (${String(e?.message || e).slice(0, 120)})`);
  }
}

if (pgOk) {
  let testUserId = null;
  try {
    // Apply the baseline, lifecycle schema, and this change's additive bundle
    // uniqueness migration. Other platform migrations remain owned by startup.
    await pgClient.query(`CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT now())`);
    for (const file of ["001-initial.sql", "010-tenants.sql", "014-artifact-retention.sql", "052-v2-artifact-bundles.sql"]) {
      const sql = fs.readFileSync(path.join(process.cwd(), "src", "database", "migrations", file), "utf8");
      await pgClient.query(sql);
      await pgClient.query(`INSERT INTO _migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`, [file]);
      console.log(`  [db] applied: ${file}`);
    }
    const lifecycleColumns = await pgClient.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name='artifacts' AND column_name IN ('org_id','lifecycle_state','retention_class','expires_at','deleted_at','pinned','path')`,
    );
    const bundleIndex = await pgClient.query(
      `SELECT 1 FROM pg_indexes WHERE tablename='artifacts' AND indexname='idx_artifacts_v2_bundle_identity'`,
    );
    check("G: migrations 014 and 052 applied (lifecycle columns and bundle index exist)",
      lifecycleColumns.rows.length === 7 && bundleIndex.rowCount === 1);

    // fixture rows (dummy hash — not a credential)
    const email = `artifact-lifecycle-test-${Date.now()}@example.invalid`;
    testUserId = (await pgClient.query(
      `INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id`,
      [email, crypto.randomUUID()])).rows[0].id;
    const taskId = (await pgClient.query(
      `INSERT INTO tasks (user_id, source_url) VALUES ($1, $2) RETURNING id`,
      [testUserId, "http://fixture.local/lifecycle"])).rows[0].id;

    const T_DB = Date.parse("2026-03-01T00:00:00.000Z");
    const iso = (ms) => new Date(ms).toISOString();
    const sweepJobId = "job-db-sweep";
    const sweepEvidenceDir = path.join(BASE, "artifacts", sweepJobId);
    fs.mkdirSync(sweepEvidenceDir, { recursive: true });
    initializeManagedLegacyArtifactLifecycle(sweepEvidenceDir, {
      jobId: sweepJobId,
      retentionClass: "temp",
      clock: clockAt(T0),
    });
    fs.writeFileSync(path.join(sweepEvidenceDir, "evidence.json"), "{}");
    const sweepProjectDir = `${sweepEvidenceDir}-project`;
    fs.mkdirSync(sweepProjectDir, { recursive: true });
    fs.writeFileSync(path.join(sweepProjectDir, "index.html"), "synthetic");
    await pgClient.query(
      `INSERT INTO artifacts
         (task_id, stage, artifact_type, storage_key, path, size_bytes, retention_class, expires_at)
       VALUES
         ($1, 'exploration', 'evidence-bundle', $2, $2, 2, 'temp', $3),
         ($1, 'reconstruction', 'project-bundle', $4, $4, 9, 'temp', $3)`,
      [taskId, sweepJobId, iso(T0 + DAY), `${sweepJobId}-project`],
    );
    const synchronizedSweep = await sweepWithDatabase({
      base: BASE,
      clock: clockAt(T_DB),
      execute: true,
      syncDatabase: true,
      taskId,
      onlyJobId: sweepJobId,
      onlyOrgId: null,
    });
    const sweptBundleRows = await pgClient.query(
      `SELECT lifecycle_state, deleted_at FROM artifacts
       WHERE task_id = $1 AND artifact_type IN ('evidence-bundle','project-bundle')`,
      [taskId],
    );
    check("G: DB retention tombstones v2 bundles only after the paired filesystem sweep",
      synchronizedSweep.database?.markedExpired === 2 &&
        synchronizedSweep.database?.purged === 2 &&
        sweptBundleRows.rowCount === 2 &&
        sweptBundleRows.rows.every((row) => row.lifecycle_state === "purged" && row.deleted_at instanceof Date) &&
        !fs.existsSync(sweepEvidenceDir) &&
        !fs.existsSync(sweepProjectDir),
      JSON.stringify({ database: synchronizedSweep.database, rows: sweptBundleRows.rows }));

    const { syncV2ArtifactBundles } = await import("../src/database/task-repository.js");
    const bundleRows = [
      {
        stage: "exploration",
        artifactType: "evidence-bundle",
        storageKey: "job-db-bundle",
        path: "job-db-bundle",
        sizeBytes: 123,
        retentionClass: "completed",
        expiresAt: iso(T_DB + 30 * DAY),
        pinned: false,
      },
      {
        stage: "reconstruction",
        artifactType: "project-bundle",
        storageKey: "job-db-bundle-project",
        path: "job-db-bundle-project",
        sizeBytes: 456,
        retentionClass: "completed",
        expiresAt: iso(T_DB + 30 * DAY),
        pinned: false,
      },
    ];
    const firstSync = await syncV2ArtifactBundles(taskId, testUserId, bundleRows);
    const secondSync = await syncV2ArtifactBundles(taskId, testUserId, bundleRows);
    const persistedBundles = await pgClient.query(
      `SELECT artifact_type, storage_key, size_bytes, org_id FROM artifacts
       WHERE task_id = $1 AND artifact_type IN ('evidence-bundle','project-bundle')
         AND storage_key = ANY($2::text[])
       ORDER BY artifact_type`,
      [taskId, ["job-db-bundle", "job-db-bundle-project"]],
    );
    check("G: v2 evidence/project inventory persists two owner-scoped logical bundles",
      firstSync === 2 &&
        secondSync === 2 &&
        persistedBundles.rowCount === 2 &&
        persistedBundles.rows.reduce((sum, row) => sum + Number(row.size_bytes), 0) === 579 &&
        persistedBundles.rows.every((row) => row.org_id === null),
      JSON.stringify(persistedBundles.rows));
    let invalidBundleRejected = false;
    try {
      await syncV2ArtifactBundles(taskId, testUserId, [
        { ...bundleRows[0], storageKey: "../escape", path: "../escape" },
      ]);
    } catch { invalidBundleRejected = true; }
    check("G: v2 inventory rejects traversal paths before database writes", invalidBundleRejected);
    // artifacts.org_id is a UUID column — the DB part uses real UUIDs (the
    // filesystem layer accepts any org string; the layers are independent)
    const orgA = crypto.randomUUID();
    const orgB = crypto.randomUUID();
    const ins = (path_, orgId, expiresAt, pinned = false) =>
      pgClient.query(
        `INSERT INTO artifacts (task_id, stage, artifact_type, storage_key, org_id, path, size_bytes, retention_class, expires_at, pinned)
         VALUES ($1,'exploration','page',$2,$3,$4,100,'temp',$5,$6) RETURNING id`,
        [taskId, path_, orgId, path_, expiresAt, pinned]);
    const aExpired = (await ins("alpha/job-expired/pages/a.png", orgA, iso(T_DB - 2 * DAY))).rows[0].id;
    const aFresh   = (await ins("alpha/job-fresh/pages/b.png", orgA, iso(T_DB + 30 * DAY))).rows[0].id;
    const aPinned  = (await ins("beta/job-pinned/pages/c.png", orgB, iso(T_DB - 2 * DAY), true)).rows[0].id;
    const aLegacy  = (await ins("job-legacy/pages/d.png", null, iso(T_DB - 2 * DAY))).rows[0].id;

    // dbMarkExpired with the injected clock: expired rows are STAGED (not deleted).
    // Scoped to THIS test's task so parallel runs sharing the compose DB don't interfere.
    const marked = await dbMarkExpired({ clock: clockAt(T_DB), client: pgClient, taskId });
    const markedIds = marked.map((r) => r.id).sort();
    check("G: dbMarkExpired (injected clock) stages exactly the expired, unpinned rows",
      markedIds.join(",") === [aExpired, aLegacy].sort().join(","), markedIds.join(","));
    check("G: staged rows are lifecycle_state='expired', NOT yet tombstoned",
      (await pgClient.query(`SELECT deleted_at FROM artifacts WHERE id = $1`, [aExpired])).rows[0].deleted_at === null);

    // dbPurgeExpired tombstones them (deleted_at set by the injected clock)
    const purged = await dbPurgeExpired({ clock: clockAt(T_DB + DAY), client: pgClient, taskId });
    check("G: dbPurgeExpired tombstones the staged rows with deleted_at",
      purged.map((r) => r.id).sort().join(",") === markedIds.join(",") &&
      (await pgClient.query(`SELECT lifecycle_state, deleted_at FROM artifacts WHERE id = $1`, [aExpired])).rows[0].lifecycle_state === "purged");

    check("G: fresh + pinned rows untouched by the DB sweep",
      (await pgClient.query(`SELECT lifecycle_state, deleted_at FROM artifacts WHERE id = ANY($1)`, [[aFresh, aPinned]]))
        .rows.every((r) => r.lifecycle_state === "active" && r.deleted_at === null));

    const usage = await dbUsageByOrg({ client: pgClient });
    const alphaUsage = usage.find((u) => u.orgId === orgA);
    const betaUsage = usage.find((u) => u.orgId === orgB);
    check("G: dbUsageByOrg groups retained artifacts per org (purged rows excluded)",
      alphaUsage?.artifacts === 1 && alphaUsage.bytes === 100 && betaUsage?.artifacts === 1,
      JSON.stringify(usage));
    check("G: two-stage DB sweep is idempotent (second pass touches nothing)",
      (await dbMarkExpired({ clock: clockAt(T_DB + 2 * DAY), client: pgClient, taskId })).length === 0 &&
      (await dbPurgeExpired({ clock: clockAt(T_DB + 2 * DAY), client: pgClient, taskId })).length === 0);
  } catch (e) {
    check("G: PostgreSQL part completed", false, String(e?.message || e));
  } finally {
    if (testUserId) { try { await pgClient.query(`DELETE FROM users WHERE id = $1`, [testUserId]); } catch {} }
    try { await pgClient.end(); } catch {}
  }
} else if (lifecycleTestDb) {
  skip("G: migration 014 application", "disposable PostgreSQL test database unreachable");
  skip("G: dbMarkExpired/dbPurgeExpired/dbUsageByOrg", "disposable PostgreSQL test database unreachable");
}

// ============ result ============
fs.rmSync(BASE, { recursive: true, force: true });
if (PREV_RETENTION === undefined) delete process.env.RETENTION_DAYS; else process.env.RETENTION_DAYS = PREV_RETENTION;
const fails = results.filter((r) => !r).length;
console.log(`\nRESULT: ${fails ? "FAIL" : "PASS"}  (${results.length - fails}/${results.length} checks passed)`);
process.exit(fails ? 1 : 0);
