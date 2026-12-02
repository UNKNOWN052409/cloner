import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  assertArtifactDirectoryPath,
  artifactPathFor,
  isSafeArtifactSegment,
  legacyArtifactPath,
  userArtifactPathFor,
  readManifest,
  setV2RetentionForStatus,
  sweep as artifactSweep,
} from "../storage/artifact-lifecycle.js";

const CLEANUP_LEASE_MS = 5 * 60_000;
const RETRY_BASE_MS = 15_000;

function pathStat(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function assertScopedOutput(row, base) {
  const userId = row.userId ?? null;
  if (!isSafeArtifactSegment(row.jobId)) throw new Error("cleanup job identity is invalid");
  if (row.orgId !== null && !isSafeArtifactSegment(row.orgId)) {
    throw new Error("cleanup organization scope is invalid");
  }
  if (userId !== null && !isSafeArtifactSegment(userId)) {
    throw new Error("cleanup user scope is invalid");
  }
  const artifactsRoot = path.resolve(base, "artifacts");
  if (!row.orgId && userId) {
    const userOutput = userArtifactPathFor(userId, row.jobId, base);
    assertArtifactDirectoryPath(
      artifactsRoot,
      path.join(artifactsRoot, "users", userId),
      { allowMissing: true },
    );
    if (pathStat(userOutput)) {
      assertArtifactDirectoryPath(artifactsRoot, userOutput);
      return userOutput;
    }
    const legacyOutput = legacyArtifactPath(row.jobId, base);
    assertArtifactDirectoryPath(artifactsRoot, legacyOutput, { allowMissing: true });
    const legacyLifecycle = readManifest(legacyOutput)?.lifecycle;
    if (
      legacyLifecycle?.jobId === row.jobId &&
      legacyLifecycle?.managedLegacy === true &&
      legacyLifecycle?.managedUser !== true &&
      legacyLifecycle?.orgId == null
    ) return legacyOutput;
    return userOutput;
  }
  const output = row.orgId
    ? artifactPathFor(row.orgId, row.jobId, base)
    : legacyArtifactPath(row.jobId, base);
  assertArtifactDirectoryPath(artifactsRoot, output, { allowMissing: true });
  return output;
}

function validateExistingOutput(row, outputDir, projectDir, base) {
  const userId = row.userId ?? null;
  const root = path.resolve(base, "artifacts");
  const scopeParent = row.orgId
    ? path.join(root, row.orgId)
    : userId
      ? path.join(root, "users", userId)
      : root;
  assertArtifactDirectoryPath(root, outputDir, { allowMissing: true });
  assertArtifactDirectoryPath(root, projectDir, { allowMissing: true });
  const rootStat = pathStat(root);
  const scopeStat = scopeParent === root ? rootStat : pathStat(scopeParent);
  const evidenceStat = pathStat(outputDir);
  const projectStat = pathStat(projectDir);
  if (rootStat && (!rootStat.isDirectory() || rootStat.isSymbolicLink())) {
    throw new Error("artifact root is not a real directory");
  }
  if (scopeStat && (!scopeStat.isDirectory() || scopeStat.isSymbolicLink())) {
    throw new Error("artifact scope root is not a real directory");
  }
  for (const [target, stat] of [[outputDir, evidenceStat], [projectDir, projectStat]]) {
    if (!stat) continue;
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("artifact output is not a real directory");
    }
    const relative = path.relative(root, path.resolve(target));
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error("artifact output escaped its root");
    }
  }
  if (!evidenceStat && projectStat) {
    throw new Error("project output exists without its evidence bundle");
  }
  if (!evidenceStat) return null;

  const manifest = readManifest(outputDir);
  const lifecycle = manifest?.lifecycle;
  const matchingScope = row.orgId
    ? lifecycle?.orgId === row.orgId && lifecycle?.managedLegacy !== true && lifecycle?.managedUser !== true
    : userId
      ? (
        lifecycle?.userId === userId && lifecycle?.managedUser === true &&
        lifecycle?.orgId == null && lifecycle?.managedLegacy !== true
      ) || (
        lifecycle?.jobId === row.jobId && lifecycle?.managedLegacy === true &&
        lifecycle?.orgId == null && lifecycle?.managedUser !== true
      )
      : lifecycle?.managedLegacy === true &&
        (lifecycle?.orgId === undefined || lifecycle.orgId === null) &&
        lifecycle?.userId == null && lifecycle?.managedUser !== true;
  if (!lifecycle || lifecycle.jobId !== row.jobId || !matchingScope) {
    throw new Error("artifact lifecycle marker does not match the cleanup intent");
  }
  return lifecycle;
}

function removePairedOutput(row, base) {
  const outputDir = assertScopedOutput(row, base);
  const projectDir = `${outputDir}-project`;
  const lifecycle = validateExistingOutput(row, outputDir, projectDir, base);
  if (lifecycle && lifecycle.lifecycleState !== "staged-delete") {
    const updated = setV2RetentionForStatus(outputDir, "deleted");
    if (updated?.retentionClass !== "deleted") {
      throw new Error("artifact lifecycle marker could not be marked deleted");
    }
  }

  const result = artifactSweep({
    base,
    execute: true,
    onlyJobId: row.jobId,
    onlyOrgId: row.orgId,
    onlyUserId: lifecycle?.managedUser === true ? lifecycle.userId : null,
  });
  if (
    result.errors.length ||
    result.stagingQuarantined.some((entry) => path.basename(entry.dir).startsWith(`${row.jobId}.`)) ||
    fs.existsSync(outputDir) ||
    fs.existsSync(projectDir)
  ) {
    throw new Error("paired artifact cleanup did not finish");
  }
}

function retryDelay(attempts) {
  return Math.min(60 * 60_000, RETRY_BASE_MS * (2 ** Math.min(Math.max(0, attempts - 1), 8)));
}

export function createArtifactDeletionRecovery({ queue, taskRepo, base = process.cwd() } = {}) {
  if (!queue || !taskRepo) throw new Error("artifact deletion recovery requires a queue and task repository");
  const inFlight = new Map();
  let timer = null;

  async function processClaim(claim) {
    const outcome = { taskId: claim.taskId, jobId: claim.jobId, status: "pending" };
  let leaseLost = false;
  const renewLease = () => taskRepo.renewArtifactCleanupLease(claim.taskId, claim.leaseToken, {
    leaseMs: CLEANUP_LEASE_MS,
  }).then((renewed) => {
    if (!renewed) leaseLost = true;
    return renewed;
  }).catch(() => {
    leaseLost = true;
    return false;
  });
  const heartbeat = setInterval(() => { void renewLease(); }, 60_000);
  heartbeat.unref?.();
    try {
      let state = await queue.getExecutionState(claim.jobId);
      if (state === "waiting") state = await queue.cancelPendingExecution(claim.jobId);
      if (state !== "finished") {
        await taskRepo.retryArtifactCleanupJob(claim.taskId, claim.leaseToken, {
          retryAfterMs: RETRY_BASE_MS,
          failed: false,
        });
        outcome.reason = state;
        return outcome;
      }

    if (leaseLost || !(await renewLease())) throw new Error("cleanup lease is no longer owned");
      removePairedOutput(claim, base);
    if (!(await taskRepo.completeArtifactCleanupJob(claim.taskId, claim.leaseToken))) {
      throw new Error("cleanup lease was lost before completion");
    }
      outcome.status = "completed";
      return outcome;
    } catch {
      await taskRepo.retryArtifactCleanupJob(claim.taskId, claim.leaseToken, {
        retryAfterMs: retryDelay(claim.attempts),
      }).catch(() => false);
      outcome.reason = "cleanup_failed";
      return outcome;
  } finally {
    clearInterval(heartbeat);
    }
  }

  async function runTask(taskId, { waitMs = 0 } = {}) {
    if (inFlight.has(taskId)) return inFlight.get(taskId);
    const work = (async () => {
      const deadline = Date.now() + Math.max(0, Math.min(60_000, Number(waitMs) || 0));
      do {
        const claims = await taskRepo.claimArtifactCleanupJobs({
          taskId,
          limit: 1,
          leaseMs: CLEANUP_LEASE_MS,
        });
        if (claims.length) return processClaim(claims[0]);

        const existing = await taskRepo.getArtifactCleanupJob(taskId);
        if (existing?.status === "completed") return { taskId, status: "completed" };
        if (Date.now() >= deadline) return { taskId, status: "busy" };
        await sleep(Math.min(250, Math.max(25, deadline - Date.now())));
      } while (Date.now() <= deadline);

      return { taskId, status: "busy" };
    })();
    inFlight.set(taskId, work);
    try {
      return await work;
    } finally {
      if (inFlight.get(taskId) === work) inFlight.delete(taskId);
    }
  }

  async function runBatch({ limit = 20 } = {}) {
    const safeLimit = Math.max(1, Math.min(5, Math.trunc(Number(limit) || 20)));
    const claims = await taskRepo.claimArtifactCleanupJobs({
      limit: safeLimit,
      leaseMs: CLEANUP_LEASE_MS,
    });
    return Promise.all(claims.map(processClaim));
  }

  function start({ intervalMs = 15_000 } = {}) {
    if (timer) return;
    const tick = () => {
      runBatch().catch(() => {});
    };
    tick();
    timer = setInterval(tick, intervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { runTask, runBatch, start, stop };
}
