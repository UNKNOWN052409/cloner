// Task repository (spec §5): persistent task CRUD in PostgreSQL.
// Replaces the filesystem JSON store. Ownership enforced via user_id.
import { query, withTransaction } from "../database/client.js";

export async function createTask({ userId, url, orgId = null, options = {} }) {
  const result = await query(
    `INSERT INTO tasks (user_id, org_id, source_url, options)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [userId, orgId, url, JSON.stringify(options)]
  );
  const task = result.rows[0];
  await addTaskEvent(task.id, "task.created", { url });
  return task;
}

export async function getTask(taskId, userId) {
  const result = await query(
    "SELECT * FROM tasks WHERE id = $1 AND user_id = $2",
    [taskId, userId]
  );
  return result.rows[0] || null;
}

export async function getV2TaskByJobId(jobId) {
  if (typeof jobId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(jobId)) return null;
  const result = await query(
    `SELECT id, user_id AS "userId", org_id AS "orgId", status, options
     FROM tasks
     WHERE options->>'pipeline' = 'v2' AND options->>'jobId' = $1
     ORDER BY updated_at DESC
     LIMIT 2`,
    [jobId],
  );
  return result.rows.length === 1 ? result.rows[0] : null;
}

export async function listTasks(userId, { status, limit = 50, offset = 0 } = {}) {
  let sql = "SELECT * FROM tasks WHERE user_id = $1";
  const params = [userId];
  if (status) { sql += " AND status = $2"; params.push(status); }
  sql += " ORDER BY created_at DESC LIMIT $" + (params.length + 1) + " OFFSET $" + (params.length + 2);
  params.push(limit, offset);
  const result = await query(sql, params);
  return result.rows;
}

// hunt G5.3 fix: updateTask interpolated patch KEYS straight into SET ...
// (keys are caller-controlled in JS) — an object like { "source_url = 'x',
// status = 'hacked' WHERE id = 'y' --": 1 } would execute as SQL. Values were
// always parameterized, but column NAMES must come from a fixed allowlist of
// the tasks table.
const TASKS_COLUMNS = new Set([
  "user_id", "source_url", "options", "status", "current_stage",
  "progress", "error", "retry_count",
  "started_at", "completed_at", "updated_at", "created_at",
]);

export async function updateTask(taskId, userId, patch) {
  const keys = Object.keys(patch || {});
  if (!keys.length) return getTask(taskId, userId);
  for (const k of keys) {
    if (!TASKS_COLUMNS.has(k)) throw new Error(`updateTask: unknown column "${k}" (not in tasks allowlist)`);
  }
  const sets = keys.map((k, i) => `${k} = $${i + 3}`).join(", ");
  const values = keys.map((k) => patch[k]);
  const result = await query(
    `UPDATE tasks SET ${sets}, updated_at = now() WHERE id = $1 AND user_id = $2 RETURNING *`,
    [taskId, userId, ...values]
  );
  return result.rows[0] || null;
}

export async function deleteTask(taskId, userId, {
  actorUserId = userId,
  reason = "user_request",
  artifactCleanupJobId = null,
} = {}) {
  if (!["user_request", "admin", "retention"].includes(reason)) {
    throw new Error("deleteTask: invalid deletion reason");
  }
  if (
    artifactCleanupJobId !== null &&
    (typeof artifactCleanupJobId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(artifactCleanupJobId))
  ) {
    throw new Error("deleteTask: artifact cleanup job ID is invalid");
  }

  return withTransaction(async (client) => {
    const taskResult = await client.query(
      `SELECT id, user_id, org_id FROM tasks
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [taskId, userId],
    );
    const task = taskResult.rows[0];
    if (!task) {
      const prior = await client.query(
        `SELECT task_id, owner_user_id, org_id, actor_user_id, reason, artifact_count, deleted_at
         FROM task_deletion_records
         WHERE task_id = $1 AND owner_user_id = $2`,
        [taskId, userId],
      );
      if (!prior.rows[0]) return null;
      if (artifactCleanupJobId) {
        await client.query(
          `INSERT INTO task_artifact_cleanup_jobs (task_id, job_id, org_id)
           VALUES ($1, $2, $3)
           ON CONFLICT (task_id) DO NOTHING`,
          [prior.rows[0].task_id, artifactCleanupJobId, prior.rows[0].org_id],
        );
      }
      return deletionReceipt(prior.rows[0], true);
    }

    const artifactResult = await client.query(
      "SELECT count(*)::int AS count FROM artifacts WHERE task_id = $1",
      [task.id],
    );
    const artifactCount = artifactResult.rows[0].count;
    const deleted = await client.query(
      "DELETE FROM tasks WHERE id = $1 AND user_id = $2 RETURNING id",
      [task.id, userId],
    );
    if (deleted.rowCount !== 1) return null;

    const record = await client.query(
      `INSERT INTO task_deletion_records
         (task_id, owner_user_id, org_id, actor_user_id, reason, artifact_count)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING task_id, owner_user_id, org_id, actor_user_id, reason, artifact_count, deleted_at`,
      [task.id, task.user_id, task.org_id, actorUserId, reason, artifactCount],
    );
    if (artifactCleanupJobId) {
      await client.query(
        `INSERT INTO task_artifact_cleanup_jobs (task_id, job_id, org_id)
         VALUES ($1, $2, $3)`,
        [task.id, artifactCleanupJobId, task.org_id],
      );
    }
    return deletionReceipt(record.rows[0], false);
  });
}

function cleanupClaim(row) {
  return {
    taskId: row.task_id,
    jobId: row.job_id,
    orgId: row.org_id,
    userId: row.owner_user_id,
    attempts: row.attempts,
    leaseToken: row.lease_token,
  };
}

export async function claimArtifactCleanupJobs({
  taskId = null,
  limit = 20,
  leaseMs = 5 * 60_000,
} = {}) {
  if (taskId !== null && (typeof taskId !== "string" || !/^[0-9a-f-]{36}$/i.test(taskId))) {
    throw new Error("claimArtifactCleanupJobs: task ID is invalid");
  }
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 20)));
  const safeLeaseMs = Math.max(1_000, Math.min(15 * 60_000, Math.trunc(Number(leaseMs) || 5 * 60_000)));
  return withTransaction(async (client) => {
    const result = await client.query(
      `WITH claimable AS (
         SELECT task_id
         FROM task_artifact_cleanup_jobs
         WHERE status <> 'completed'
           AND next_attempt_at <= now()
           AND (status = 'pending' OR lease_until <= now())
           AND ($1::uuid IS NULL OR task_id = $1::uuid)
         ORDER BY created_at
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       UPDATE task_artifact_cleanup_jobs AS cleanup
       SET status = 'processing',
           attempts = cleanup.attempts + 1,
           lease_token = gen_random_uuid(),
           lease_until = now() + ($3::double precision * interval '1 millisecond'),
           last_error = NULL,
           updated_at = now()
       FROM claimable
       JOIN task_deletion_records AS deletion
         ON deletion.task_id = claimable.task_id
       WHERE cleanup.task_id = claimable.task_id
       RETURNING cleanup.task_id, cleanup.job_id, cleanup.org_id,
                 cleanup.attempts, cleanup.lease_token, deletion.owner_user_id`,
      [taskId, safeLimit, safeLeaseMs],
    );
    return result.rows.map(cleanupClaim);
  });
}

export async function getArtifactCleanupJob(taskId) {
  const result = await query(
    `SELECT task_id, job_id, org_id, status, attempts, next_attempt_at,
            lease_until, last_error, completed_at
     FROM task_artifact_cleanup_jobs
     WHERE task_id = $1`,
    [taskId],
  );
  return result.rows[0] || null;
}

export async function completeArtifactCleanupJob(taskId, leaseToken) {
  const result = await query(
    `UPDATE task_artifact_cleanup_jobs
     SET status = 'completed',
         lease_token = NULL,
         lease_until = NULL,
         last_error = NULL,
         completed_at = now(),
         updated_at = now()
     WHERE task_id = $1 AND status = 'processing' AND lease_token = $2`,
    [taskId, leaseToken],
  );
  return result.rowCount === 1;
}

export async function renewArtifactCleanupLease(taskId, leaseToken, { leaseMs = 5 * 60_000 } = {}) {
  const safeLeaseMs = Math.max(1_000, Math.min(15 * 60_000, Math.trunc(Number(leaseMs) || 5 * 60_000)));
  const result = await query(
    `UPDATE task_artifact_cleanup_jobs
     SET lease_until = now() + ($3::double precision * interval '1 millisecond'),
         updated_at = now()
     WHERE task_id = $1 AND status = 'processing' AND lease_token = $2`,
    [taskId, leaseToken, safeLeaseMs],
  );
  return result.rowCount === 1;
}

export async function retryArtifactCleanupJob(taskId, leaseToken, { retryAfterMs = 60_000, failed = true } = {}) {
  const safeRetryMs = Math.max(1_000, Math.min(60 * 60_000, Math.trunc(Number(retryAfterMs) || 60_000)));
  const result = await query(
    `UPDATE task_artifact_cleanup_jobs
     SET status = 'pending',
         lease_token = NULL,
         lease_until = NULL,
         next_attempt_at = now() + ($3::double precision * interval '1 millisecond'),
         last_error = CASE WHEN $4::boolean THEN 'cleanup_failed' ELSE NULL END,
         updated_at = now()
     WHERE task_id = $1 AND status = 'processing' AND lease_token = $2`,
    [taskId, leaseToken, safeRetryMs, failed],
  );
  return result.rowCount === 1;
}

function deletionReceipt(row, alreadyDeleted) {
  return {
    taskId: row.task_id,
    ownerUserId: row.owner_user_id,
    orgId: row.org_id,
    actorUserId: row.actor_user_id,
    reason: row.reason,
    artifactCount: row.artifact_count,
    deletedAt: row.deleted_at,
    alreadyDeleted,
  };
}

// stage management (spec §3: explicit stage transitions)
export async function setStage(taskId, stage, status = "in_progress", result = null, error = null) {
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO task_stages (task_id, stage, status, started_at) VALUES ($1, $2, $3, now())`,
      [taskId, stage, status]
    );
    await client.query(
      `UPDATE tasks SET current_stage = $1, updated_at = now() WHERE id = $2`,
      [stage, taskId]
    );
  });
}

export async function completeStage(taskId, stage, result = null, error = null) {
  const duration = Date.now() - Date.now(); // will be computed properly
  await query(
    `UPDATE task_stages SET status = $1, completed_at = now(), result = $2, error = $3
     WHERE task_id = $4 AND stage = $5 AND status = 'in_progress'`,
    [error ? "failed" : "completed", result ? JSON.stringify(result) : null, error, taskId, stage]
  );
}

export async function getStages(taskId, userId) {
  const result = await query(
    `SELECT ts.* FROM task_stages ts JOIN tasks t ON t.id = ts.task_id
     WHERE ts.task_id = $1 AND t.user_id = $2 ORDER BY ts.created_at`,
    [taskId, userId]
  );
  return result.rows;
}

export async function addTaskEvent(taskId, eventType, payload = {}) {
  await query(
    "INSERT INTO task_events (task_id, event_type, payload) VALUES ($1, $2, $3)",
    [taskId, eventType, JSON.stringify(payload)]
  );
}

export async function getTaskEvents(taskId, userId, limit = 100) {
  const result = await query(
    `SELECT te.* FROM task_events te JOIN tasks t ON t.id = te.task_id
     WHERE te.task_id = $1 AND t.user_id = $2 ORDER BY te.created_at DESC LIMIT $3`,
    [taskId, userId, limit]
  );
  return result.rows;
}

export async function addArtifact(taskId, stage, type, storageKey, mimeType, sizeBytes, checksum) {
  await query(
    `INSERT INTO artifacts (task_id, stage, artifact_type, storage_key, mime_type, size_bytes, checksum)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [taskId, stage, type, storageKey, mimeType, sizeBytes, checksum]
  );
}

const V2_BUNDLE_TYPES = new Set(["evidence-bundle", "project-bundle"]);

function validateV2Bundle(bundle, { userId = null } = {}) {
  if (!bundle || typeof bundle !== "object" || !V2_BUNDLE_TYPES.has(bundle.artifactType)) {
    throw new Error("syncV2ArtifactBundles: unsupported bundle type");
  }
  if (typeof bundle.storageKey !== "string" || !bundle.storageKey || bundle.storageKey.includes("\0")) {
    throw new Error("syncV2ArtifactBundles: storageKey is invalid");
  }
  if (typeof bundle.path !== "string" || bundle.path !== bundle.storageKey) {
    throw new Error("syncV2ArtifactBundles: path must match storageKey");
  }
  const segments = bundle.path.replace(/\\/g, "/").split("/");
  if (
    bundle.path.startsWith("/") ||
    /^[A-Za-z]:/.test(bundle.path) ||
    ![1, 2, 3].includes(segments.length) ||
    segments.some((segment) =>
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.includes("\0") ||
      segment.includes(":")
    )
  ) {
    throw new Error("syncV2ArtifactBundles: path must be a safe relative path");
  }
  if (segments.length === 3 && (segments[0] !== "users" || segments[1] !== String(userId || ""))) {
    throw new Error("syncV2ArtifactBundles: personal bundle path must match the task owner");
  }
  if (!Number.isSafeInteger(bundle.sizeBytes) || bundle.sizeBytes < 0) {
    throw new Error("syncV2ArtifactBundles: sizeBytes must be a non-negative safe integer");
  }
  if (typeof bundle.stage !== "string" || !bundle.stage) {
    throw new Error("syncV2ArtifactBundles: stage is required");
  }
  if (typeof bundle.retentionClass !== "string" || !bundle.retentionClass) {
    throw new Error("syncV2ArtifactBundles: retentionClass is required");
  }
  if (bundle.pinned !== undefined && typeof bundle.pinned !== "boolean") {
    throw new Error("syncV2ArtifactBundles: pinned must be boolean");
  }
  if (bundle.expiresAt !== null && bundle.expiresAt !== undefined && !Number.isFinite(Date.parse(bundle.expiresAt))) {
    throw new Error("syncV2ArtifactBundles: expiresAt must be a valid timestamp or null");
  }
}

// Persist a bounded v2 inventory: one logical evidence bundle and, when it
// exists, one generated-project bundle. Database ownership and tenant scope
// come from the task row rather than caller-provided organization metadata.
export async function syncV2ArtifactBundles(taskId, userId, bundles) {
  if (!taskId || !userId || !Array.isArray(bundles) || bundles.length < 1 || bundles.length > 2) {
    throw new Error("syncV2ArtifactBundles: task, owner, and one or two bundles are required");
  }
  const seenTypes = new Set();
  const seenPaths = new Set();
  for (const bundle of bundles) {
    validateV2Bundle(bundle, { userId });
    if (seenTypes.has(bundle.artifactType) || seenPaths.has(bundle.path)) {
      throw new Error("syncV2ArtifactBundles: duplicate bundle type or path");
    }
    seenTypes.add(bundle.artifactType);
    seenPaths.add(bundle.path);
  }
  if (!seenTypes.has("evidence-bundle")) {
    throw new Error("syncV2ArtifactBundles: evidence bundle is required");
  }

  return withTransaction(async (client) => {
    let synced = 0;
    for (const bundle of bundles) {
      const result = await client.query(
        `INSERT INTO artifacts
           (task_id, org_id, stage, artifact_type, storage_key, path, size_bytes,
            checksum, retention_class, expires_at, pinned)
         SELECT t.id, t.org_id, $3, $4, $5, $5, $6, $7, $8, $9, $10
         FROM tasks t
         WHERE t.id = $1 AND t.user_id = $2
         ON CONFLICT (task_id, storage_key)
           WHERE artifact_type IN ('evidence-bundle', 'project-bundle')
         DO UPDATE SET
           org_id = EXCLUDED.org_id,
           stage = EXCLUDED.stage,
           artifact_type = EXCLUDED.artifact_type,
           path = EXCLUDED.path,
           size_bytes = EXCLUDED.size_bytes,
           checksum = EXCLUDED.checksum,
           retention_class = CASE WHEN artifacts.pinned THEN artifacts.retention_class ELSE EXCLUDED.retention_class END,
           expires_at = CASE WHEN artifacts.pinned THEN artifacts.expires_at ELSE EXCLUDED.expires_at END,
            pinned = artifacts.pinned OR EXCLUDED.pinned,
           lifecycle_state = CASE WHEN artifacts.pinned THEN artifacts.lifecycle_state ELSE 'active' END,
           deleted_at = CASE WHEN artifacts.pinned THEN artifacts.deleted_at ELSE NULL END
         RETURNING id`,
        [
          taskId,
          userId,
          bundle.stage,
          bundle.artifactType,
          bundle.storageKey,
          bundle.sizeBytes,
          bundle.checksum || null,
          bundle.retentionClass,
          bundle.expiresAt || null,
          bundle.pinned === true,
        ],
      );
      if (result.rowCount !== 1) {
        throw new Error("syncV2ArtifactBundles: task is missing or not owned by the caller");
      }
      synced += 1;
    }
    return synced;
  });
}

export async function getArtifacts(taskId, userId) {
  const result = await query(
    `SELECT a.* FROM artifacts a JOIN tasks t ON t.id = a.task_id
     WHERE a.task_id = $1 AND t.user_id = $2 ORDER BY a.created_at`,
    [taskId, userId]
  );
  return result.rows;
}
