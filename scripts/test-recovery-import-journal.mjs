#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { closePool } from "../src/database/client.js";
import {
  RecoveryError,
  loadRecoveryTransaction,
  publishRecoveryTransaction,
  recoveryTransactionPath,
  reconcileRecoveryImportLocked,
  saveRecoveryShell,
  validateRecoveryTransaction,
  withRecoveryImportLock,
} from "../src/platform/session-recovery.js";

const results = [];
const check = (name, ok, detail = "") => {
  results.push(Boolean(ok));
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

function makeFixture({
  artifactSource = true,
  artifactDestination = false,
  projectSource = true,
  projectDestination = false,
  orgId = null,
  projectRestored = true,
  writeJournal = true,
} = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-recovery-journal-"));
  const jobId = `rec-journal-${crypto.randomBytes(8).toString("hex")}`;
  const artifactsBase = path.join(base, "artifacts");
  const artifactRoot = orgId ? path.join(artifactsBase, orgId) : artifactsBase;
  const stagingRoot = path.join(artifactsBase, ".recovery-staging");
  const stagingDir = path.join(stagingRoot, `import-${crypto.randomBytes(8).toString("hex")}`);
  const artifactsDir = path.join(artifactRoot, jobId);
  const projectDir = `${artifactsDir}-project`;
  const projectSourcePath = path.join(stagingDir, "project");
  const transactionPath = recoveryTransactionPath(jobId, base);
  const owner = { userId: "fixture-owner", orgId };
  const shell = {
    jobId,
    kind: "recovery-shell",
    status: "recoverable",
    owner,
    artifactsDir,
    projectDir,
    projectRestored,
    orgId,
    createdAt: "2026-11-29T00:00:00.000Z",
    sourceTask: { jobId: "source-fixture", originalUrl: "https://example.test/" },
    context: { task: { jobId: "source-fixture" } },
    evidence: { validated: 1, total: 1 },
    history: [{ at: "2026-11-29T00:00:00.000Z", event: "fixture import" }],
  };
  const journal = {
    formatVersion: 1,
    jobId,
    owner,
    orgId,
    shell,
    lifecyclePatch: {
      jobId,
      orgId,
      recoveredFrom: "source-fixture",
      recoveredAt: "2026-11-29T00:00:00.000Z",
      lifecycleState: "active",
      retentionClass: "completed",
      pinned: false,
      expiresAt: "2026-12-14T00:00:00.000Z",
    },
    stagingDir,
    artifactsDir,
    projectDir,
    projectRestored,
  };

  fs.mkdirSync(stagingRoot, { recursive: true });
  if (artifactSource) {
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(path.join(stagingDir, "context.json"), "{\"fixture\":true}");
    fs.writeFileSync(path.join(stagingDir, "manifest.json"), JSON.stringify({
      jobId: "source-fixture",
      originalUrl: "https://example.test/",
      pages: [],
    }));
  }
  if (artifactDestination) {
    fs.mkdirSync(artifactsDir, { recursive: true });
    fs.writeFileSync(path.join(artifactsDir, "manifest.json"), JSON.stringify({
      jobId: "source-fixture",
      originalUrl: "https://example.test/",
      pages: [],
    }));
  }
  if (projectSource) {
    fs.mkdirSync(projectSourcePath, { recursive: true });
    fs.writeFileSync(path.join(projectSourcePath, "index.html"), "<!doctype html><title>fixture</title>");
  }
  if (projectDestination) {
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "index.html"), "<!doctype html><title>fixture</title>");
  }
  fs.mkdirSync(path.dirname(transactionPath), { recursive: true });
  if (writeJournal) fs.writeFileSync(transactionPath, JSON.stringify(journal));
  return {
    base,
    jobId,
    journal,
    transactionPath,
    stagingRoot,
    stagingDir,
    artifactsDir,
    projectSourcePath,
    projectDir,
  };
}

async function expectRejects(operation) {
  try {
    await operation();
    return false;
  } catch (error) {
    return error instanceof Error || error instanceof RecoveryError;
  }
}

async function reconcile(fixture) {
  return withRecoveryImportLock(fixture.jobId, () =>
    reconcileRecoveryImportLocked(fixture.jobId, fixture.base));
}

try {
  const valid = makeFixture();
  try {
    const loaded = loadRecoveryTransaction(valid.jobId, valid.base);
    check("valid transaction descriptor loads after schema and path validation",
      loaded.jobId === valid.jobId && validateRecoveryTransaction(loaded, {
        jobId: valid.jobId,
        base: valid.base,
      }).jobId === valid.jobId);

    const committed = await reconcile(valid);
    const manifest = JSON.parse(fs.readFileSync(path.join(valid.artifactsDir, "manifest.json"), "utf8"));
    check("source-only project and artifact states reconcile to committed output",
      committed.jobId === valid.jobId &&
      fs.existsSync(valid.artifactsDir) &&
      fs.existsSync(path.join(valid.projectDir, "index.html")) &&
      !fs.existsSync(valid.stagingDir) &&
      !fs.existsSync(valid.transactionPath) &&
      !fs.existsSync(path.join(valid.artifactsDir, "context.json")));
    check("manifest re-key and lifecycle agree with the shell",
      manifest.jobId === valid.jobId &&
      manifest.lifecycle?.jobId === valid.jobId &&
      manifest.lifecycle?.recoveredFrom === "source-fixture" &&
      manifest.lifecycle?.expiresAt === valid.journal.lifecyclePatch.expiresAt);
  } finally {
    fs.rmSync(valid.base, { recursive: true, force: true });
  }

  const alreadyPromoted = makeFixture({
    artifactSource: false,
    artifactDestination: true,
    projectSource: false,
    projectDestination: true,
  });
  try {
    const committed = await reconcile(alreadyPromoted);
    check("destination-only project and artifact states finish idempotently",
      committed.jobId === alreadyPromoted.jobId &&
      fs.existsSync(path.join(alreadyPromoted.artifactsDir, "manifest.json")) &&
      !fs.existsSync(alreadyPromoted.transactionPath));
  } finally {
    fs.rmSync(alreadyPromoted.base, { recursive: true, force: true });
  }

  const staleShell = makeFixture({
    artifactSource: false,
    artifactDestination: true,
    projectSource: false,
    projectDestination: true,
  });
  try {
    const newerShell = { ...staleShell.journal.shell, status: "resuming", history: [
      ...staleShell.journal.shell.history,
      { at: "2026-11-29T00:00:01.000Z", event: "newer shell state" },
    ] };
    saveRecoveryShell(newerShell, staleShell.base);
    const before = fs.readFileSync(path.join(staleShell.base, "platform-data", "recovery", `${staleShell.jobId}.json`));
    await reconcile(staleShell);
    const after = fs.readFileSync(path.join(staleShell.base, "platform-data", "recovery", `${staleShell.jobId}.json`));
    check("stale journal cleanup preserves a newer committed shell byte-for-byte",
      before.equals(after) && !fs.existsSync(staleShell.transactionPath));
  } finally {
    fs.rmSync(staleShell.base, { recursive: true, force: true });
  }

  const pendingReconstruction = makeFixture({
    artifactSource: true,
    artifactDestination: false,
    projectSource: false,
    projectDestination: false,
    projectRestored: false,
  });
  try {
    const committed = await reconcile(pendingReconstruction);
    check("reconstruction-pending recovery commits without a project directory",
      committed.projectRestored === false &&
      fs.existsSync(pendingReconstruction.artifactsDir) &&
      !fs.existsSync(pendingReconstruction.projectDir) &&
      !fs.existsSync(pendingReconstruction.transactionPath));
  } finally {
    fs.rmSync(pendingReconstruction.base, { recursive: true, force: true });
  }

  const staleManifestTemp = makeFixture({
    artifactSource: false,
    artifactDestination: true,
    projectSource: false,
    projectDestination: true,
  });
  try {
    const temp = path.join(staleManifestTemp.artifactsDir, ".manifest.recovery.tmp");
    fs.writeFileSync(temp, "{\"partial\":");
    const committed = await reconcile(staleManifestTemp);
    check("retry removes only a regular transaction-owned manifest temp",
      committed.jobId === staleManifestTemp.jobId &&
      !fs.existsSync(temp) &&
      JSON.parse(fs.readFileSync(path.join(staleManifestTemp.artifactsDir, "manifest.json"), "utf8"))
        .lifecycle?.jobId === staleManifestTemp.jobId);
  } finally {
    fs.rmSync(staleManifestTemp.base, { recursive: true, force: true });
  }

  const unpublished = makeFixture({ writeJournal: false });
  try {
    const tempPath = `${unpublished.transactionPath}.tmp`;
    fs.writeFileSync(tempPath, "keep");
    const rejected = await expectRejects(() =>
      publishRecoveryTransaction(unpublished.journal, unpublished.base));
    check("journal publication refuses and preserves a pre-existing temp file",
      rejected &&
      fs.readFileSync(tempPath, "utf8") === "keep" &&
      !fs.existsSync(unpublished.transactionPath));
    fs.rmSync(tempPath, { force: true });
    const published = publishRecoveryTransaction(unpublished.journal, unpublished.base);
    check("journal publication atomically installs a validated transaction",
      published.jobId === unpublished.jobId &&
      loadRecoveryTransaction(unpublished.jobId, unpublished.base)?.jobId === unpublished.jobId);
  } finally {
    fs.rmSync(unpublished.base, { recursive: true, force: true });
  }

  const bothArtifacts = makeFixture({ artifactSource: true, artifactDestination: true });
  try {
    const rejected = await expectRejects(() => reconcile(bothArtifacts));
    check("ambiguous source-and-destination artifact state fails closed",
      rejected && fs.existsSync(bothArtifacts.stagingDir) &&
      fs.existsSync(bothArtifacts.artifactsDir) &&
      fs.existsSync(bothArtifacts.transactionPath));
  } finally {
    fs.rmSync(bothArtifacts.base, { recursive: true, force: true });
  }

  const missingArtifacts = makeFixture({
    artifactSource: false,
    artifactDestination: false,
    projectSource: false,
    projectDestination: true,
  });
  try {
    let missingError = null;
    try { await reconcile(missingArtifacts); }
    catch (error) { missingError = error; }
    check("missing source and destination fail closed without consuming journal",
      Boolean(missingError) && fs.existsSync(missingArtifacts.transactionPath),
      missingError?.message || "no error");
  } finally {
    fs.rmSync(missingArtifacts.base, { recursive: true, force: true });
  }

  const bothProjects = makeFixture({ projectSource: true, projectDestination: true });
  try {
    const rejected = await expectRejects(() => reconcile(bothProjects));
    check("ambiguous source-and-destination project state fails closed",
      rejected && fs.existsSync(bothProjects.projectSourcePath) &&
      fs.existsSync(path.join(bothProjects.projectDir, "index.html")) &&
      fs.existsSync(bothProjects.transactionPath));
  } finally {
    fs.rmSync(bothProjects.base, { recursive: true, force: true });
  }

  const missingProjects = makeFixture({ projectSource: false, projectDestination: false });
  try {
    const rejected = await expectRejects(() => reconcile(missingProjects));
    check("missing restored project state fails closed without consuming journal",
      rejected && fs.existsSync(missingProjects.transactionPath));
  } finally {
    fs.rmSync(missingProjects.base, { recursive: true, force: true });
  }

  const outsideSentinelBase = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-recovery-journal-outside-"));
  const outsideSentinel = path.join(outsideSentinelBase, "sentinel.txt");
  fs.writeFileSync(outsideSentinel, "unchanged");
  const escaping = makeFixture();
  try {
    const outsideJournal = {
      ...escaping.journal,
      stagingDir: outsideSentinelBase,
      shell: { ...escaping.journal.shell, artifactsDir: outsideSentinelBase },
    };
    check("escaping transaction paths are rejected before filesystem mutation",
      await expectRejects(() => validateRecoveryTransaction(outsideJournal, {
        jobId: escaping.jobId,
        base: escaping.base,
      })) && fs.readFileSync(outsideSentinel, "utf8") === "unchanged" &&
      fs.existsSync(escaping.transactionPath));

    const mismatched = { ...escaping.journal, jobId: "rec-different-job" };
    check("journal and filename job IDs must agree",
      await expectRejects(() => validateRecoveryTransaction(mismatched, {
        jobId: escaping.jobId,
        base: escaping.base,
      })));
    const unsafeOwner = {
      ...escaping.journal,
      owner: { userId: "../outside", orgId: null },
    };
    check("unsafe transaction owner IDs are rejected",
      await expectRejects(() => validateRecoveryTransaction(unsafeOwner, {
        jobId: escaping.jobId,
        base: escaping.base,
      })));

    fs.writeFileSync(escaping.transactionPath, "{");
    check("malformed transaction JSON fails closed",
      await expectRejects(() => loadRecoveryTransaction(escaping.jobId, escaping.base)));
  } finally {
    fs.rmSync(escaping.base, { recursive: true, force: true });
    fs.rmSync(outsideSentinelBase, { recursive: true, force: true });
  }

  const linked = makeFixture();
  const linkedOutside = path.join(linked.base, "outside");
  const linkedProject = linked.projectSourcePath;
  try {
    fs.mkdirSync(linkedOutside, { recursive: true });
    fs.rmSync(linkedProject, { recursive: true, force: true });
    fs.symlinkSync(linkedOutside, linkedProject, process.platform === "win32" ? "junction" : "dir");
    fs.writeFileSync(path.join(linkedOutside, "sentinel.txt"), "unchanged");
    check("symlinked project source fails closed without outside writes",
      await expectRejects(() => validateRecoveryTransaction(linked.journal, {
        jobId: linked.jobId,
        base: linked.base,
      })) &&
      fs.readFileSync(path.join(linkedOutside, "sentinel.txt"), "utf8") === "unchanged" &&
      fs.existsSync(linked.transactionPath));
  } finally {
    fs.rmSync(linked.base, { recursive: true, force: true });
  }

  const linkedStaging = makeFixture();
  const linkedStagingOutside = path.join(linkedStaging.base, "outside-staging");
  try {
    fs.mkdirSync(linkedStagingOutside, { recursive: true });
    fs.rmSync(linkedStaging.stagingDir, { recursive: true, force: true });
    fs.symlinkSync(linkedStagingOutside, linkedStaging.stagingDir,
      process.platform === "win32" ? "junction" : "dir");
    fs.writeFileSync(path.join(linkedStagingOutside, "sentinel.txt"), "unchanged");
    check("symlinked staging directory fails closed",
      await expectRejects(() => loadRecoveryTransaction(linkedStaging.jobId, linkedStaging.base)) &&
      fs.readFileSync(path.join(linkedStagingOutside, "sentinel.txt"), "utf8") === "unchanged" &&
      fs.existsSync(linkedStaging.transactionPath));
  } finally {
    fs.rmSync(linkedStaging.base, { recursive: true, force: true });
  }

  const linkedDestination = makeFixture({
    artifactSource: false,
    artifactDestination: true,
    projectSource: false,
    projectDestination: true,
  });
  const linkedDestinationOutside = path.join(linkedDestination.base, "outside-artifacts");
  try {
    fs.mkdirSync(linkedDestinationOutside, { recursive: true });
    fs.rmSync(linkedDestination.artifactsDir, { recursive: true, force: true });
    fs.symlinkSync(linkedDestinationOutside, linkedDestination.artifactsDir,
      process.platform === "win32" ? "junction" : "dir");
    fs.writeFileSync(path.join(linkedDestinationOutside, "sentinel.txt"), "unchanged");
    check("symlinked artifact destination fails closed",
      await expectRejects(() => loadRecoveryTransaction(linkedDestination.jobId, linkedDestination.base)) &&
      fs.readFileSync(path.join(linkedDestinationOutside, "sentinel.txt"), "utf8") === "unchanged" &&
      fs.existsSync(linkedDestination.transactionPath));
  } finally {
    fs.rmSync(linkedDestination.base, { recursive: true, force: true });
  }

  let unsafePathRejected = false;
  try { recoveryTransactionPath("../outside", process.cwd()); } catch { unsafePathRejected = true; }
  check("unsafe journal IDs cannot build a transaction path", unsafePathRejected);
} catch (error) {
  console.error(error);
  results.push(false);
}

console.log(`\n${results.filter(Boolean).length}/${results.length} recovery journal checks passed`);
await closePool();
if (results.some((result) => !result)) process.exitCode = 1;
