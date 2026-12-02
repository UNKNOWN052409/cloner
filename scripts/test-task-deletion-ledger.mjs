#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { authorizeFixtureTarget } from "./lib/target-authorization-fixture.mjs";

const databaseName = process.env.PGDATABASE || "";
if (
  process.env.CLONER_TEST_DATABASE !== "1" ||
  databaseName !== "cloner_test_task_deletion"
) {
  console.error(
    "REFUSED: set CLONER_TEST_DATABASE=1 and PGDATABASE=cloner_test_task_deletion for the disposable deletion-ledger database.",
  );
  process.exit(2);
}

const testSuffix = crypto.randomBytes(10).toString("hex");
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-task-deletion-ledger-"));
const previousCwd = process.cwd();
const previousQueueBackend = process.env.CLONER_QUEUE_BACKEND;
const previousPrivateAllowlist = process.env.CLONER_PRIVATE_TARGET_URL_ALLOWLIST;
process.chdir(tempRoot);
process.env.CLONER_QUEUE_BACKEND = "memory";

const checks = [];
let database;
let server;
let queue;
let originalQueueEnqueue;
let releaseV2Run;
let tasks;
let sessions;
let ownerId = null;
let foreignId = null;
let organizationId = null;
let v2JobId = null;
let v2Url = null;
const databaseTaskIds = [];
const localTaskIds = [];
const triggerName = `cloner_test_fail_task_delete_${testSuffix}`;
const triggerFunction = `cloner_test_raise_task_delete_${testSuffix}`;
const v2DelayTriggerName = `cloner_test_delay_v2_insert_${testSuffix}`;
const v2DelayTriggerFunction = `cloner_test_delay_v2_fn_${testSuffix}`;
const v2MirrorFailTriggerName = `cloner_test_fail_v2_mirror_${testSuffix}`;
const v2MirrorFailTriggerFunction = `cloner_test_fail_v2_mirror_fn_${testSuffix}`;
const terminalUpdateTrigger = `cloner_test_fail_v2_terminal_${testSuffix}`;
const terminalUpdateFunction = `cloner_test_fail_v2_terminal_fn_${testSuffix}`;
const heldV2Urls = new Set();
const v2MirrorRetryUrl = `http://127.0.0.1:1/v2-mirror-retry-fixture-${testSuffix}`;

function check(name, passed, detail = "") {
  checks.push({ name, passed: Boolean(passed) });
  console.log(`${passed ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function countForTask(taskId) {
  const result = await database.query(
    "SELECT count(*)::int AS count FROM task_deletion_records WHERE task_id = $1",
    [taskId],
  );
  return result.rows[0].count;
}

async function httpDelete(base, localTaskId, token) {
  const response = await fetch(`${base}/api/tasks/${encodeURIComponent(localTaskId)}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  });
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

async function httpCreateTask(base, body, token, orgId = null) {
  const requestBody = authorizeFixtureTarget("POST", "/api/tasks", body);
  const response = await fetch(`${base}/api/tasks`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      origin: base,
      ...(orgId ? { "x-org-id": orgId } : {}),
    },
    body: JSON.stringify(requestBody),
  });
  const result = await response.json().catch(() => null);
  return { status: response.status, body: result };
}

try {
  const migrationDb = await import("../src/database/client.js");
  await migrationDb.migrate();
  database = migrationDb;
  const migrationFiles = fs.readdirSync(path.join(projectRoot, "src", "database", "migrations"))
    .filter((file) => file.endsWith(".sql"));
  const appliedMigrations = await database.query("SELECT count(*)::int AS count FROM _migrations");
  check(
    "all forward-only migrations apply in the isolated database",
    appliedMigrations.rows[0].count === migrationFiles.length,
    `${appliedMigrations.rows[0].count} applied / ${migrationFiles.length} total`,
  );
  if (appliedMigrations.rows[0].count !== migrationFiles.length) {
    throw new Error("test database migration set is incomplete");
  }

  const ledgerTable = await database.query(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = current_schema() AND table_name = 'task_deletion_records'`,
  );
  check("deletion ledger migration exists", ledgerTable.rowCount === 1);
  if (ledgerTable.rowCount !== 1) throw new Error("task_deletion_records migration is missing");
  const cleanupOutbox = await database.query(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = current_schema() AND table_name = 'task_artifact_cleanup_jobs'`,
  );
  check("durable artifact cleanup outbox migration exists", cleanupOutbox.rowCount === 1);
  if (cleanupOutbox.rowCount !== 1) throw new Error("task_artifact_cleanup_jobs migration is missing");

  const auth = await import("../src/auth/auth-service.js");
  const tenants = await import("../src/database/tenant-repository.js");
  const taskRepo = await import("../src/database/task-repository.js");
  const { createArtifactDeletionRecovery } = await import("../src/platform/artifact-deletion-recovery.js");
  tasks = await import("../src/platform/tasks.js");
  sessions = await import("../src/platform/sessions.js");
  const { startPlatform } = await import("../src/platform/server.js");

  const suffix = testSuffix;
  const ownerEmail = `deletion-owner-${suffix}@example.invalid`;
  const foreignEmail = `deletion-other-${suffix}@example.invalid`;
  const ownerSecret = `T-${crypto.randomBytes(20).toString("hex")}!`;
  const foreignSecret = `T-${crypto.randomBytes(20).toString("hex")}!`;
  const owner = await auth.registerUser(ownerEmail, ownerSecret);
  ownerId = owner.id;
  const foreign = await auth.registerUser(foreignEmail, foreignSecret);
  foreignId = foreign.id;
  const ownerSession = await auth.loginUser(ownerEmail, ownerSecret);
  const foreignSession = await auth.loginUser(foreignEmail, foreignSecret);
  const organization = await tenants.createOrganization({
    name: `Deletion ledger fixture ${suffix}`,
    slug: `deletion-ledger-${suffix}`,
    ownerUserId: owner.id,
  });
  organizationId = organization.id;
  await tenants.addOrgMember(organization.id, foreign.id, "member");
  const ownerScope = await tenants.resolveTenantContext(owner.id, organization.id);

  const routeTask = await tenants.createOrgTask({
    ctx: ownerScope,
    url: "https://deletion-fixture.example/site",
  });
  databaseTaskIds.push(routeTask.id);
  await database.query(
    `INSERT INTO artifacts (task_id, stage, artifact_type, storage_key)
     VALUES ($1, 'capture', 'page', 'synthetic/page-a'), ($1, 'capture', 'image', 'synthetic/image-a')`,
    [routeTask.id],
  );
  const localRouteTask = tasks.createTask({
    url: "https://deletion-fixture.example/site",
    userId: owner.id,
  });
  localTaskIds.push(localRouteTask.id);
  tasks.attachDbTask(localRouteTask.id, routeTask.id);

  await database.query(`
    CREATE OR REPLACE FUNCTION ${v2DelayTriggerFunction}() RETURNS trigger
    LANGUAGE plpgsql AS $body$
    BEGIN
      IF NEW.options->>'pipeline' = 'v2' THEN
        PERFORM pg_sleep(0.6);
      END IF;
      RETURN NEW;
    END;
    $body$
  `);
  await database.query(`
    CREATE TRIGGER ${v2DelayTriggerName}
    BEFORE INSERT ON tasks
    FOR EACH ROW EXECUTE FUNCTION ${v2DelayTriggerFunction}()
  `);

  server = await startPlatform({ port: 0 });
  const base = `http://127.0.0.1:${server.port}`;

  const historicalJobId = `exp-historical-artifact-${testSuffix}`;
  const historicalTask = await taskRepo.createTask({
    userId: owner.id,
    url: "https://deletion-fixture.example/historical",
    options: { pipeline: "v2", jobId: historicalJobId },
  });
  databaseTaskIds.push(historicalTask.id);
  const { createArtifactStoreForJob } = await import("../src/storage/artifact-lifecycle.js");
  const historicalStore = createArtifactStoreForJob({
    artifactsRoot: path.join(tempRoot, "artifacts"),
    jobId: historicalJobId,
  });
  historicalStore.writeText("pages/private-owner.txt", "historical personal artifact");
  const historicalProjectDir = `${historicalStore.dir}-project`;
  fs.mkdirSync(historicalProjectDir, { recursive: true });
  fs.writeFileSync(path.join(historicalProjectDir, "index.html"), "<!doctype html><title>historical owner</title>");
  const readHistoricalArtifact = (token) => fetch(
    `${base}/api/jobs/${historicalJobId}/artifacts/pages/private-owner.txt`,
    { headers: token ? { authorization: `Bearer ${token}` } : {} },
  );
  const [ownerHistoricalResponse, foreignHistoricalResponse, anonymousHistoricalResponse] = await Promise.all([
    readHistoricalArtifact(ownerSession.token),
    readHistoricalArtifact(foreignSession.token),
    readHistoricalArtifact(null),
  ]);
  check(
    "persisted owner can read a historical shared-root artifact after its queue registry is absent",
    ownerHistoricalResponse.status === 200 &&
      await ownerHistoricalResponse.text() === "historical personal artifact" &&
      foreignHistoricalResponse.status === 404 &&
      anonymousHistoricalResponse.status === 404,
    `owner=${ownerHistoricalResponse.status} foreign=${foreignHistoricalResponse.status} anonymous=${anonymousHistoricalResponse.status}`,
  );
  const foreignExportResponse = await fetch(`${base}/api/export/${historicalJobId}`, {
    method: "POST",
    headers: { authorization: `Bearer ${foreignSession.token}`, origin: base },
  });
  const ownerExportResponse = await fetch(`${base}/api/export/${historicalJobId}`, {
    method: "POST",
    headers: { authorization: `Bearer ${ownerSession.token}`, origin: base },
  });
  const ownerExportBody = await ownerExportResponse.json().catch(() => null);
  const ownerDownloadResponse = await fetch(`${base}/api/export/${historicalJobId}/download`, {
    headers: { authorization: `Bearer ${ownerSession.token}` },
  });
  const ownerDownloadBytes = Buffer.from(await ownerDownloadResponse.arrayBuffer());
  const foreignDownloadResponse = await fetch(`${base}/api/export/${historicalJobId}/download`, {
    headers: { authorization: `Bearer ${foreignSession.token}` },
  });
  check(
    "persisted owner alone can export and download a historical shared-root project",
    foreignExportResponse.status === 404 &&
      ownerExportResponse.status === 200 &&
      ownerExportBody?.ok === true &&
      ownerDownloadResponse.status === 200 &&
      ownerDownloadBytes.subarray(0, 2).toString("ascii") === "PK" &&
      foreignDownloadResponse.status === 404,
    `foreignExport=${foreignExportResponse.status} ownerExport=${ownerExportResponse.status} ownerDownload=${ownerDownloadResponse.status} foreignDownload=${foreignDownloadResponse.status}`,
  );

  const foreignDelete = await httpDelete(base, localRouteTask.id, foreignSession.token);
  check(
    "foreign owner receives 404 and cannot delete the local task or DB row",
    foreignDelete.status === 404 &&
      fs.existsSync(tasks.taskDir(localRouteTask.id)) &&
      (await database.query("SELECT 1 FROM tasks WHERE id = $1", [routeTask.id])).rowCount === 1 &&
      (await countForTask(routeTask.id)) === 0,
    `HTTP ${foreignDelete.status}`,
  );

  const activeSession = await sessions.acquire(localRouteTask.id);
  check(
    "browser session fixture is active before the owner delete attempt",
    sessions.get(localRouteTask.id) === activeSession,
  );

  await database.query(`
    CREATE OR REPLACE FUNCTION ${triggerFunction}() RETURNS trigger
    LANGUAGE plpgsql AS $body$
    BEGIN
      RAISE EXCEPTION 'synthetic deletion-ledger failure';
    END;
    $body$
  `);
  await database.query(`
    CREATE TRIGGER ${triggerName}
    BEFORE INSERT ON task_deletion_records
    FOR EACH ROW EXECUTE FUNCTION ${triggerFunction}()
  `);

  const failedDelete = await httpDelete(base, localRouteTask.id, ownerSession.token);
  check(
    "database ledger failure returns 503 and preserves the local task and browser session",
    failedDelete.status === 503 &&
      fs.existsSync(tasks.taskDir(localRouteTask.id)) &&
      sessions.get(localRouteTask.id) === activeSession,
    `HTTP ${failedDelete.status}`,
  );
  check(
    "ledger failure rolls back task and artifact cascades",
    (await database.query("SELECT 1 FROM tasks WHERE id = $1", [routeTask.id])).rowCount === 1 &&
      (await database.query("SELECT count(*)::int AS count FROM artifacts WHERE task_id = $1", [routeTask.id])).rows[0].count === 2 &&
      (await countForTask(routeTask.id)) === 0,
  );
  await database.query(`DROP TRIGGER ${triggerName} ON task_deletion_records`);
  await database.query(`DROP FUNCTION ${triggerFunction}()`);

  const successfulDelete = await httpDelete(base, localRouteTask.id, ownerSession.token);
  const receiptResult = await database.query(
    `SELECT task_id, owner_user_id, org_id, actor_user_id, reason, artifact_count, deleted_at
     FROM task_deletion_records WHERE task_id = $1`,
    [routeTask.id],
  );
  const receipt = receiptResult.rows[0];
  check(
    "owner retry deletes the task and receives HTTP success",
    successfulDelete.status === 200 &&
      !fs.existsSync(tasks.taskDir(localRouteTask.id)) &&
      sessions.get(localRouteTask.id) === null &&
      (await database.query("SELECT 1 FROM tasks WHERE id = $1", [routeTask.id])).rowCount === 0 &&
      (await database.query("SELECT 1 FROM artifacts WHERE task_id = $1", [routeTask.id])).rowCount === 0,
    `HTTP ${successfulDelete.status}`,
  );
  check(
    "ledger keeps only deletion metadata after cascaded rows are gone",
    receiptResult.rowCount === 1 &&
      receipt.task_id === routeTask.id &&
      receipt.owner_user_id === owner.id &&
      receipt.org_id === organization.id &&
      receipt.actor_user_id === owner.id &&
      receipt.reason === "user_request" &&
      receipt.artifact_count === 2 &&
      receipt.deleted_at instanceof Date,
    JSON.stringify(receipt || null),
  );

  const queueModule = await import("../src/queues/clone-queue.js");
  queue = queueModule.getCloneQueue();
  await queue.ready;
  originalQueueEnqueue = queue.enqueue.bind(queue);
  v2Url = `http://127.0.0.1:1/v2-delete-fixture-${testSuffix}`;
  heldV2Urls.add(v2Url);
  const previousPrivateAllowlist = process.env.CLONER_PRIVATE_TARGET_URL_ALLOWLIST;
  process.env.CLONER_PRIVATE_TARGET_URL_ALLOWLIST = v2Url;
  queue.enqueue = (job) => {
    if (heldV2Urls.has(job.payload?.url)) {
      return originalQueueEnqueue({
        ...job,
        run: async () => new Promise((resolve) => { releaseV2Run = resolve; }),
      });
    }
    return originalQueueEnqueue(job);
  };
  const v2Created = await httpCreateTask(
    base,
    { url: v2Url, pipeline: "v2" },
    ownerSession.token,
    organization.id,
  );
  v2JobId = v2Created.body?.id || null;
  check(
    "authenticated v2 fixture is queued without starting a browser",
    v2Created.status === 200 && typeof v2JobId === "string" &&
      queue.getEntry(v2JobId)?.owner?.userId === owner.id &&
      queue.getEntry(v2JobId)?.owner?.orgId === organization.id,
    `HTTP ${v2Created.status}`,
  );

  await database.query(`
    CREATE OR REPLACE FUNCTION ${triggerFunction}() RETURNS trigger
    LANGUAGE plpgsql AS $body$
    BEGIN
      RAISE EXCEPTION 'synthetic v2 deletion-ledger failure';
    END;
    $body$
  `);
  await database.query(`
    CREATE TRIGGER ${triggerName}
    BEFORE INSERT ON task_deletion_records
    FOR EACH ROW EXECUTE FUNCTION ${triggerFunction}()
  `);
  const v2FailedDelete = v2JobId
    ? await httpDelete(base, v2JobId, foreignSession.token)
    : { status: 0, body: null };
  const v2EntryAfterFailure = v2JobId ? queue.getEntry(v2JobId) : null;
  const failedMirrorId = v2EntryAfterFailure?.dbTaskId || null;
  const failedMirrorRow = failedMirrorId
    ? await database.query("SELECT 1 FROM tasks WHERE id = $1", [failedMirrorId])
    : { rowCount: 0 };
  const failedV2LedgerCount = failedMirrorId ? await countForTask(failedMirrorId) : 0;
  if (failedMirrorId && !databaseTaskIds.includes(failedMirrorId)) databaseTaskIds.push(failedMirrorId);
  check(
    "v2 ledger failure preserves its database task and queued work for retry",
    v2FailedDelete.status === 503 &&
      failedMirrorRow.rowCount === 1 &&
      failedV2LedgerCount === 0 &&
      v2EntryAfterFailure?.cancelRequested !== true,
    `HTTP ${v2FailedDelete.status} taskRow=${failedMirrorRow.rowCount} ledger=${failedV2LedgerCount}`,
  );
  await database.query(`DROP TRIGGER ${triggerName} ON task_deletion_records`);
  await database.query(`DROP FUNCTION ${triggerFunction}()`);

  const v2Delete = v2JobId
    ? await httpDelete(base, v2JobId, foreignSession.token)
    : { status: 0, body: null };
  await new Promise((resolve) => setTimeout(resolve, 800));
  const v2Entry = v2JobId ? queue.getEntry(v2JobId) : null;
  const v2MirrorRows = v2JobId
    ? await database.query(
      `SELECT id FROM tasks
       WHERE user_id = $1 AND options->>'jobId' = $2`,
      [owner.id, v2JobId],
    )
    : { rows: [] };
  const v2TaskId = v2Entry?.dbTaskId || v2MirrorRows.rows[0]?.id || null;
  if (v2TaskId && !databaseTaskIds.includes(v2TaskId)) databaseTaskIds.push(v2TaskId);
  const v2Ledger = v2TaskId
    ? await database.query(
      `SELECT task_id, owner_user_id, org_id, actor_user_id, reason, artifact_count
       FROM task_deletion_records WHERE task_id = $1`,
      [v2TaskId],
    )
    : { rows: [] };
  check(
    "v2 DELETE waits for its database mirror, records deletion, then removes the task row",
    v2Delete.status === 200 &&
      v2TaskId !== null &&
      v2MirrorRows.rowCount === 0 &&
      v2Ledger.rowCount === 1 &&
      v2Ledger.rows[0].owner_user_id === owner.id &&
      v2Ledger.rows[0].org_id === organization.id &&
      v2Ledger.rows[0].actor_user_id === foreign.id &&
      v2Ledger.rows[0].reason === "user_request",
    `HTTP ${v2Delete.status} taskRow=${v2MirrorRows.rowCount} ledger=${v2Ledger.rowCount}`,
  );

  await database.query(`
    CREATE OR REPLACE FUNCTION ${v2MirrorFailTriggerFunction}() RETURNS trigger
    LANGUAGE plpgsql AS $body$
    BEGIN
      IF NEW.options->>'pipeline' = 'v2' THEN
        RAISE EXCEPTION 'synthetic v2 mirror creation failure';
      END IF;
      RETURN NEW;
    END;
    $body$
  `);
  await database.query(`
    CREATE TRIGGER ${v2MirrorFailTriggerName}
    BEFORE INSERT ON tasks
    FOR EACH ROW EXECUTE FUNCTION ${v2MirrorFailTriggerFunction}()
  `);
  process.env.CLONER_PRIVATE_TARGET_URL_ALLOWLIST = [v2Url, v2MirrorRetryUrl].join("\n");
  heldV2Urls.add(v2MirrorRetryUrl);
  const failedMirrorCreate = await httpCreateTask(
    base,
    { url: v2MirrorRetryUrl, pipeline: "v2" },
    ownerSession.token,
    organization.id,
  );
  const failedMirrorJobId = failedMirrorCreate.body?.id || null;
  await new Promise((resolve) => setTimeout(resolve, 100));
  const failedMirrorEntry = failedMirrorJobId ? queue.getEntry(failedMirrorJobId) : null;
  const failedMirrorDelete = failedMirrorJobId
    ? await httpDelete(base, failedMirrorJobId, foreignSession.token)
    : { status: 0, body: null };
  check(
    "failed v2 mirror creation returns 503 and preserves queued work",
    failedMirrorCreate.status === 200 &&
      failedMirrorDelete.status === 503 &&
      failedMirrorEntry?.cancelRequested !== true &&
      failedMirrorJobId !== null,
    `create=${failedMirrorCreate.status} delete=${failedMirrorDelete.status}`,
  );
  await database.query(`DROP TRIGGER ${v2MirrorFailTriggerName} ON tasks`);
  await database.query(`DROP FUNCTION ${v2MirrorFailTriggerFunction}()`);
  const retriedMirrorDelete = failedMirrorJobId
    ? await httpDelete(base, failedMirrorJobId, foreignSession.token)
    : { status: 0, body: null };
  const retriedMirrorTaskId = failedMirrorJobId
    ? queue.getEntry(failedMirrorJobId)?.dbTaskId || null
    : null;
  if (retriedMirrorTaskId && !databaseTaskIds.includes(retriedMirrorTaskId)) {
    databaseTaskIds.push(retriedMirrorTaskId);
  }
  const retriedMirror = failedMirrorJobId
    ? await database.query(
      `SELECT task_id, owner_user_id, org_id, actor_user_id
       FROM task_deletion_records WHERE task_id = $1`,
      [retriedMirrorTaskId],
    )
    : { rows: [] };
  check(
    "v2 DELETE retry creates the missing mirror, records it, then cancels the job",
    retriedMirrorDelete.status === 200 &&
      retriedMirror.rows.length === 1 &&
      retriedMirror.rows[0].task_id === retriedMirrorTaskId &&
      retriedMirror.rows[0].owner_user_id === owner.id &&
      retriedMirror.rows[0].org_id === organization.id &&
      retriedMirror.rows[0].actor_user_id === foreign.id &&
      queue.getEntry(failedMirrorJobId)?.cancelRequested === true,
    `HTTP ${retriedMirrorDelete.status} rows=${retriedMirror.rows.length}`,
  );
  if (releaseV2Run) {
    releaseV2Run({ jobId: v2JobId, status: "cancelled", passed: false });
    releaseV2Run = null;
  }
  if (originalQueueEnqueue && queue) {
    queue.enqueue = originalQueueEnqueue;
    originalQueueEnqueue = null;
  }

  // Exercise the v2 completion mirror end-to-end with synthetic local output:
  // the finished queue event must inventory both directories, and deleting
  // the completed task must remove both after the durable ledger commit.
  const inventoryUrl = `http://127.0.0.1:1/v2-inventory-fixture-${suffix}`;
  process.env.CLONER_PRIVATE_TARGET_URL_ALLOWLIST = [v2Url, v2MirrorRetryUrl, inventoryUrl].join("\n");
  const inventoryJobId = `exp-inventory-${suffix}`;
  const inventoryArtifactsDir = path.join(tempRoot, "artifacts", organization.id, inventoryJobId);
  const inventoryProjectDir = `${inventoryArtifactsDir}-project`;
  // Fail only this fixture's terminal update, after its inventory has been
  // written. A failed attempt must not poison later authorized reads.
  await database.query(`
    CREATE FUNCTION ${terminalUpdateFunction}() RETURNS trigger
    LANGUAGE plpgsql AS $body$
    BEGIN
      IF NEW.options->>'jobId' = '${inventoryJobId}' THEN
        RAISE EXCEPTION 'synthetic v2 terminal mirror update failure';
      END IF;
      RETURN NEW;
    END;
    $body$
  `);
  await database.query(`
    CREATE TRIGGER ${terminalUpdateTrigger}
    BEFORE UPDATE ON tasks
    FOR EACH ROW EXECUTE FUNCTION ${terminalUpdateFunction}()
  `);
  const queueEnqueue = queue.enqueue.bind(queue);
  let inventoryPayloadOrgId = null;
  queue.enqueue = (job) => {
    if (job.payload?.url !== inventoryUrl) return queueEnqueue(job);
    inventoryPayloadOrgId = job.payload?.orgId || null;
    return queueEnqueue({
      ...job,
      run: async ({ entry, report }) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const { createOrgArtifactStore } = await import("../src/storage/artifact-lifecycle.js");
        const store = createOrgArtifactStore({
          base: tempRoot,
          orgId: organization.id,
          jobId: inventoryJobId,
          retentionClass: "completed",
        });
        const lifecycle = store.lifecycle;
        fs.writeFileSync(path.join(inventoryArtifactsDir, "manifest.json"), JSON.stringify({
          jobId: inventoryJobId,
          status: "completed",
          lifecycle,
        }));
        fs.writeFileSync(path.join(inventoryArtifactsDir, "evidence.json"), "{\"safe\":true}");
        fs.mkdirSync(inventoryProjectDir, { recursive: true });
        fs.writeFileSync(path.join(inventoryProjectDir, "index.html"), "<!doctype html><title>fixture</title>");
        entry.jobId = inventoryJobId;
        entry.artifactsDir = inventoryArtifactsDir;
        entry.status = "completed";
        report("completed", { jobId: inventoryJobId, artifactsDir: inventoryArtifactsDir });
        return {
          jobId: inventoryJobId,
          artifactsDir: inventoryArtifactsDir,
          status: "completed",
          passed: true,
        };
      },
    });
  };

  const inventoryCreated = await httpCreateTask(
    base,
    { url: inventoryUrl, pipeline: "v2" },
    ownerSession.token,
    organization.id,
  );
  const inventoryHandle = inventoryCreated.body?.id || null;
  const inventoryEntry = inventoryHandle ? queue.getEntry(inventoryHandle) : null;
  const readInventoryTask = () => fetch(
    `${base}/api/tasks/${encodeURIComponent(inventoryHandle)}`,
    { headers: { authorization: `Bearer ${ownerSession.token}` }, signal: AbortSignal.timeout(5_000) },
  );
  for (let attempt = 0; attempt < 60 && !inventoryEntry?.executionFinished; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const blockedRead = await readInventoryTask();
  await blockedRead.text();
  const prematureMirror = await taskRepo.getV2TaskByJobId(inventoryJobId);
  check(
    "v2 task GET withholds completion if terminal persistence fails",
    blockedRead.status === 503 && prematureMirror === null && inventoryEntry?.status === "completed",
    `HTTP ${blockedRead.status} committed=${Boolean(prematureMirror)}`,
  );
  await database.query(`DROP TRIGGER ${terminalUpdateTrigger} ON tasks`);
  await database.query(`DROP FUNCTION ${terminalUpdateFunction}()`);
  const repairedRead = await readInventoryTask();
  const repairedBody = await repairedRead.json().catch(() => null);
  const durableInventoryTask = await taskRepo.getV2TaskByJobId(inventoryJobId);
  check(
    "v2 task GET retries a transient terminal write and returns completion only after lookup is durable",
    repairedRead.status === 200 && repairedBody?.status === "completed" &&
      durableInventoryTask?.id === inventoryEntry?.dbTaskId && durableInventoryTask?.status === "done",
    `HTTP ${repairedRead.status} committed=${durableInventoryTask?.status || "missing"}`,
  );
  const inventoryRows = inventoryEntry?.dbTaskId ? await database.query(
    `SELECT artifact_type, storage_key, org_id, size_bytes FROM artifacts
     WHERE task_id = $1 ORDER BY artifact_type`,
    [inventoryEntry.dbTaskId],
  ) : { rows: [], rowCount: 0 };
  check(
    "completed v2 mirror inventories evidence and project bundles under the task organization",
    inventoryCreated.status === 200 &&
      inventoryPayloadOrgId === organization.id &&
      inventoryEntry?.status === "completed" &&
      inventoryRows.rowCount === 2 &&
      inventoryRows.rows.every((row) => row.org_id === organization.id) &&
      inventoryRows.rows.some((row) => row.artifact_type === "evidence-bundle" && row.storage_key === `${organization.id}/${inventoryJobId}`) &&
      inventoryRows.rows.some((row) => row.artifact_type === "project-bundle" && row.storage_key === `${organization.id}/${inventoryJobId}-project`),
    JSON.stringify({ payloadOrgId: inventoryPayloadOrgId, rows: inventoryRows.rows }),
  );

  const inventoryDelete = inventoryHandle
    ? await httpDelete(base, inventoryHandle, foreignSession.token)
    : { status: 0, body: null };
  const inventoryLedger = inventoryEntry?.dbTaskId
    ? await database.query(
      "SELECT artifact_count FROM task_deletion_records WHERE task_id = $1",
      [inventoryEntry.dbTaskId],
    )
    : { rows: [] };
  check(
    "completed v2 DELETE removes both filesystem bundles and records their logical count",
    inventoryDelete.status === 200 &&
      !fs.existsSync(inventoryArtifactsDir) &&
      !fs.existsSync(inventoryProjectDir) &&
      inventoryLedger.rows[0]?.artifact_count === 2,
    `HTTP ${inventoryDelete.status} receipt=${inventoryLedger.rows[0]?.artifact_count ?? "missing"}`,
  );
  queue.enqueue = queueEnqueue;
  if (inventoryEntry?.dbTaskId && !databaseTaskIds.includes(inventoryEntry.dbTaskId)) {
    databaseTaskIds.push(inventoryEntry.dbTaskId);
  }

  // Active v2 output must remain intact while its writer is still running.
  // DELETE commits the task ledger and cancellation first, then the queue
  // performs paired cleanup after the writer resolves.
  const activeDeleteUrl = `http://127.0.0.1:1/v2-active-delete-fixture-${suffix}`;
  process.env.CLONER_PRIVATE_TARGET_URL_ALLOWLIST = [
    v2Url,
    v2MirrorRetryUrl,
    activeDeleteUrl,
  ].join("\n");
  const activeDeleteJobId = `exp-active-delete-${suffix}`;
  const activeDeleteArtifactsDir = path.join(tempRoot, "artifacts", organization.id, activeDeleteJobId);
  const activeDeleteProjectDir = `${activeDeleteArtifactsDir}-project`;
  const activeDeleteQueueEnqueue = queue.enqueue.bind(queue);
  let releaseActiveDeleteRun = null;
  let activeDeleteRunEnteredResolve;
  const activeDeleteRunEntered = new Promise((resolve) => {
    activeDeleteRunEnteredResolve = resolve;
  });
  queue.enqueue = (job) => {
    if (job.payload?.url !== activeDeleteUrl) return activeDeleteQueueEnqueue(job);
    return activeDeleteQueueEnqueue({
      ...job,
      run: async ({ entry, report }) => {
        const { createOrgArtifactStore } = await import("../src/storage/artifact-lifecycle.js");
        const store = createOrgArtifactStore({
          base: tempRoot,
          orgId: organization.id,
          jobId: activeDeleteJobId,
          retentionClass: "completed",
        });
        const lifecycle = store.lifecycle;
        fs.writeFileSync(path.join(activeDeleteArtifactsDir, "manifest.json"), JSON.stringify({
          jobId: activeDeleteJobId,
          status: "exploring",
          lifecycle,
        }));
        fs.writeFileSync(path.join(activeDeleteArtifactsDir, "evidence.json"), "{\"active\":true}");
        fs.mkdirSync(activeDeleteProjectDir, { recursive: true });
        fs.writeFileSync(path.join(activeDeleteProjectDir, "index.html"), "<!doctype html><title>active fixture</title>");
        entry.jobId = activeDeleteJobId;
        entry.artifactsDir = activeDeleteArtifactsDir;
        entry.status = "exploring";
        report("exploring", { jobId: activeDeleteJobId, artifactsDir: activeDeleteArtifactsDir });
        activeDeleteRunEnteredResolve();
        return new Promise((resolve) => { releaseActiveDeleteRun = resolve; });
      },
    });
  };

  const activeDeleteCreated = await httpCreateTask(
    base,
    { url: activeDeleteUrl, pipeline: "v2" },
    ownerSession.token,
    organization.id,
  );
  const activeDeleteHandle = activeDeleteCreated.body?.id || null;
  if (activeDeleteHandle) {
    let activeDeleteStartTimer;
    try {
      await Promise.race([
        activeDeleteRunEntered,
        new Promise((_, reject) => {
          activeDeleteStartTimer = setTimeout(
            () => reject(new Error("active v2 deletion fixture did not start")),
            5_000,
          );
        }),
      ]);
    } finally {
      clearTimeout(activeDeleteStartTimer);
    }
  }
  const activeDeleteEntry = activeDeleteHandle ? queue.getEntry(activeDeleteHandle) : null;
  const activeDeleteResponse = activeDeleteHandle
    ? await httpDelete(base, activeDeleteHandle, foreignSession.token)
    : { status: 0, body: null };
  const activeDeleteTaskId = activeDeleteEntry?.dbTaskId || null;
  const activeDeleteLedger = activeDeleteTaskId
    ? await database.query(
      "SELECT artifact_count FROM task_deletion_records WHERE task_id = $1",
      [activeDeleteTaskId],
    )
    : { rows: [] };
  const activeCleanupIntent = activeDeleteTaskId
    ? await taskRepo.getArtifactCleanupJob(activeDeleteTaskId)
    : null;
  check(
    "active v2 DELETE records its scoped cleanup intent with both logical bundles",
    activeDeleteCreated.status === 200 &&
      activeDeleteResponse.status === 200 &&
      activeDeleteResponse.body?.cleanupPending === true &&
      activeDeleteEntry?.status === "cancelled" &&
      activeDeleteEntry?.executionFinished === false &&
      activeDeleteLedger.rows[0]?.artifact_count === 2 &&
      activeCleanupIntent?.job_id === activeDeleteJobId &&
      activeCleanupIntent?.org_id === organization.id &&
      activeCleanupIntent?.status === "pending" &&
      fs.existsSync(activeDeleteArtifactsDir) &&
      fs.existsSync(activeDeleteProjectDir),
    `create=${activeDeleteCreated.status} delete=${activeDeleteResponse.status} pending=${activeDeleteResponse.body?.cleanupPending} bundles=${activeDeleteLedger.rows[0]?.artifact_count ?? "missing"} intent=${activeCleanupIntent?.status || "missing"}`,
  );

  const cleanupClaims = activeDeleteTaskId
    ? await taskRepo.claimArtifactCleanupJobs({ taskId: activeDeleteTaskId, limit: 1, leaseMs: 5_000 })
    : [];
  const competingClaims = activeDeleteTaskId
    ? await taskRepo.claimArtifactCleanupJobs({ taskId: activeDeleteTaskId, limit: 1, leaseMs: 5_000 })
    : [];
  check(
    "cleanup outbox grants one active lease and excludes a competing claimant",
    cleanupClaims.length === 1 &&
      cleanupClaims[0].jobId === activeDeleteJobId &&
      cleanupClaims[0].orgId === organization.id &&
      cleanupClaims[0].userId === owner.id &&
      competingClaims.length === 0,
    `first=${cleanupClaims.length} competing=${competingClaims.length}`,
  );
  const leaseRenewed = cleanupClaims[0]
    ? await taskRepo.renewArtifactCleanupLease(activeDeleteTaskId, cleanupClaims[0].leaseToken, { leaseMs: 5_000 })
    : false;
  const staleLeaseCompleted = cleanupClaims[0]
    ? await taskRepo.completeArtifactCleanupJob(activeDeleteTaskId, crypto.randomUUID())
    : true;
  check(
    "cleanup lease renewal succeeds while stale lease tokens cannot complete the outbox",
    leaseRenewed && staleLeaseCompleted === false,
    `renewed=${leaseRenewed} staleCompleted=${staleLeaseCompleted}`,
  );
  if (cleanupClaims[0]) {
    await taskRepo.retryArtifactCleanupJob(activeDeleteTaskId, cleanupClaims[0].leaseToken, { retryAfterMs: 1_000 });
    await database.query(
      "UPDATE task_artifact_cleanup_jobs SET next_attempt_at = now() WHERE task_id = $1",
      [activeDeleteTaskId],
    );
  }

  let recoveryQueueState = "unknown";
  const restartRecovery = createArtifactDeletionRecovery({
    queue: {
      getExecutionState: async () => recoveryQueueState,
      cancelPendingExecution: async () => "finished",
    },
    taskRepo,
    base: tempRoot,
  });
  const unavailableRecovery = activeDeleteTaskId
    ? await restartRecovery.runTask(activeDeleteTaskId)
    : { status: "missing" };
  check(
    "recovery with unavailable queue state fails closed and keeps outputs",
    unavailableRecovery.status === "pending" &&
      unavailableRecovery.reason === "unknown" &&
      fs.existsSync(activeDeleteArtifactsDir) &&
      fs.existsSync(activeDeleteProjectDir),
    `recovery=${unavailableRecovery.status} reason=${unavailableRecovery.reason || "none"}`,
  );
  if (activeDeleteTaskId) {
    await database.query(
      "UPDATE task_artifact_cleanup_jobs SET next_attempt_at = now() WHERE task_id = $1",
      [activeDeleteTaskId],
    );
  }
  recoveryQueueState = "active";
  const activeRecovery = activeDeleteTaskId
    ? await restartRecovery.runTask(activeDeleteTaskId)
    : { status: "missing" };
  check(
    "recovery with a fresh queue registry leaves active worker output intact",
    activeRecovery.status === "pending" &&
      fs.existsSync(activeDeleteArtifactsDir) &&
      fs.existsSync(activeDeleteProjectDir) &&
      (await taskRepo.getArtifactCleanupJob(activeDeleteTaskId))?.status === "pending",
    `recovery=${activeRecovery.status} reason=${activeRecovery.reason || "none"}`,
  );

  // Simulate loss of the API's closure by discarding the queue-local callback.
  // The durable intent must still remove the paired output after execution ends.
  activeDeleteEntry.deleteArtifactsRequested = false;
  activeDeleteEntry.deleteOutputCleanup = null;
  releaseActiveDeleteRun?.({
    jobId: activeDeleteJobId,
    artifactsDir: activeDeleteArtifactsDir,
    status: "completed",
    passed: true,
  });
  for (let attempt = 0; attempt < 100; attempt++) {
    if (activeDeleteEntry?.executionFinished) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  recoveryQueueState = "finished";
  check(
    "the simulated API callback loss does not remove output before worker completion",
    activeDeleteEntry?.executionFinished === true &&
      fs.existsSync(activeDeleteArtifactsDir) &&
      fs.existsSync(activeDeleteProjectDir),
    `finished=${activeDeleteEntry?.executionFinished} evidence=${fs.existsSync(activeDeleteArtifactsDir)} project=${fs.existsSync(activeDeleteProjectDir)}`,
  );
  if (activeDeleteTaskId) {
    await database.query(
      "UPDATE task_artifact_cleanup_jobs SET next_attempt_at = now() WHERE task_id = $1",
      [activeDeleteTaskId],
    );
  }
  const originalManifest = JSON.parse(fs.readFileSync(path.join(activeDeleteArtifactsDir, "manifest.json"), "utf8"));
  fs.writeFileSync(path.join(activeDeleteArtifactsDir, "manifest.json"), JSON.stringify({
    ...originalManifest,
    lifecycle: { ...originalManifest.lifecycle, orgId: crypto.randomUUID() },
  }));
  const mismatchedScopeRecovery = activeDeleteTaskId
    ? await restartRecovery.runTask(activeDeleteTaskId)
    : { status: "missing" };
  check(
    "recovery preserves output when its lifecycle organization does not match the durable scope",
    mismatchedScopeRecovery.status === "pending" &&
      mismatchedScopeRecovery.reason === "cleanup_failed" &&
      fs.existsSync(activeDeleteArtifactsDir) &&
      fs.existsSync(activeDeleteProjectDir),
    `recovery=${mismatchedScopeRecovery.status} reason=${mismatchedScopeRecovery.reason || "none"}`,
  );
  fs.writeFileSync(path.join(activeDeleteArtifactsDir, "manifest.json"), JSON.stringify(originalManifest));
  if (activeDeleteTaskId) {
    await database.query(
      "UPDATE task_artifact_cleanup_jobs SET next_attempt_at = now() WHERE task_id = $1",
      [activeDeleteTaskId],
    );
  }
  const startupRecoveryResults = activeDeleteTaskId
    ? await restartRecovery.runBatch({ limit: 20 })
    : [];
  const recoveredCleanup = startupRecoveryResults.find((result) => result.taskId === activeDeleteTaskId) ||
    { status: "missing" };
  const completedCleanupIntent = activeDeleteTaskId
    ? await taskRepo.getArtifactCleanupJob(activeDeleteTaskId)
    : null;
  check(
    "durable recovery removes paired output and completes the outbox after worker exit",
    recoveredCleanup.status === "completed" &&
      completedCleanupIntent?.status === "completed" &&
      !fs.existsSync(activeDeleteArtifactsDir) &&
      !fs.existsSync(activeDeleteProjectDir),
    `recovery=${recoveredCleanup.status} intent=${completedCleanupIntent?.status || "missing"} attempts=${completedCleanupIntent?.attempts ?? "missing"}`,
  );
  queue.enqueue = activeDeleteQueueEnqueue;
  if (activeDeleteTaskId && !databaseTaskIds.includes(activeDeleteTaskId)) {
    databaseTaskIds.push(activeDeleteTaskId);
  }

  const concurrentTask = await taskRepo.createTask({
    userId: owner.id,
    url: "https://concurrent-delete-fixture.example/",
  });
  databaseTaskIds.push(concurrentTask.id);
  await database.query(
    `INSERT INTO artifacts (task_id, stage, artifact_type, storage_key)
     VALUES ($1, 'capture', 'page', 'synthetic/concurrent-a'), ($1, 'capture', 'page', 'synthetic/concurrent-b')`,
    [concurrentTask.id],
  );
  const concurrentResults = await Promise.all([
    taskRepo.deleteTask(concurrentTask.id, owner.id, {
      actorUserId: owner.id,
      reason: "user_request",
    }),
    taskRepo.deleteTask(concurrentTask.id, owner.id, {
      actorUserId: owner.id,
      reason: "user_request",
    }),
  ]);
  check(
    "concurrent owner deletes produce one new receipt, one idempotent receipt, and one durable record",
    concurrentResults.filter((result) => result && !result.alreadyDeleted).length === 1 &&
      concurrentResults.filter((result) => result?.alreadyDeleted).length === 1 &&
      (await countForTask(concurrentTask.id)) === 1,
  );

  const unauthorizedTask = await taskRepo.createTask({
    userId: owner.id,
    url: "https://owner-scope-fixture.example/",
  });
  databaseTaskIds.push(unauthorizedTask.id);
  const deniedReceipt = await taskRepo.deleteTask(unauthorizedTask.id, foreign.id, {
    actorUserId: foreign.id,
    reason: "user_request",
  });
  const missingReceipt = await taskRepo.deleteTask(crypto.randomUUID(), owner.id, {
    actorUserId: owner.id,
    reason: "user_request",
  });
  check(
    "repository denies foreign-owner and nonexistent task deletion without a ledger row",
    deniedReceipt === null &&
      missingReceipt === null &&
      (await database.query("SELECT 1 FROM tasks WHERE id = $1", [unauthorizedTask.id])).rowCount === 1 &&
      (await countForTask(unauthorizedTask.id)) === 0,
  );

  check(
    "deletion receipt schema excludes task URL, options, file paths, and credential fields",
    (await database.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'task_deletion_records'`,
    )).rows.every(({ column_name }) =>
      !["source_url", "options", "path", "storage_key", "cookies", "storage", "username"].includes(column_name)),
  );
  const cleanupColumns = (await database.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'task_artifact_cleanup_jobs'`,
  )).rows.map(({ column_name }) => column_name);
  check(
    "cleanup outbox stores scope and job identity without URLs, content, credentials, or filesystem paths",
    cleanupColumns.includes("job_id") &&
      cleanupColumns.includes("org_id") &&
      !["source_url", "options", "path", "storage_key", "cookies", "storage", "username", "url", "payload", "absolute_path"].some((column) => cleanupColumns.includes(column)),
  );
} catch (error) {
  check("database deletion-ledger integration setup and execution", false, String(error?.message || error).slice(0, 500));
} finally {
  if (sessions) {
    for (const id of localTaskIds) {
      try { sessions.release(id); } catch {}
    }
  }
  if (releaseV2Run) {
    releaseV2Run({ jobId: v2JobId, status: "cancelled", passed: false });
    releaseV2Run = null;
  }
  if (originalQueueEnqueue && queue) {
    queue.enqueue = originalQueueEnqueue;
    originalQueueEnqueue = null;
  }
  if (server) {
    await new Promise((resolve) => server.server.close(resolve));
    await new Promise((resolve) => server.wss.close(resolve));
  }
  if (database) {
    try { await database.query(`DROP TRIGGER IF EXISTS ${triggerName} ON task_deletion_records`); } catch {}
    try { await database.query(`DROP FUNCTION IF EXISTS ${triggerFunction}()`); } catch {}
    try { await database.query(`DROP TRIGGER IF EXISTS ${v2DelayTriggerName} ON tasks`); } catch {}
    try { await database.query(`DROP FUNCTION IF EXISTS ${v2DelayTriggerFunction}()`); } catch {}
    try { await database.query(`DROP TRIGGER IF EXISTS ${v2MirrorFailTriggerName} ON tasks`); } catch {}
    try { await database.query(`DROP FUNCTION IF EXISTS ${v2MirrorFailTriggerFunction}()`); } catch {}
    try { await database.query(`DROP TRIGGER IF EXISTS ${terminalUpdateTrigger} ON tasks`); } catch {}
    try { await database.query(`DROP FUNCTION IF EXISTS ${terminalUpdateFunction}()`); } catch {}
    if (ownerId) {
      try {
        const pendingMirror = await database.query(
          "SELECT id FROM tasks WHERE user_id = $1 AND source_url = ANY($2::text[])",
          [ownerId, [v2Url, v2MirrorRetryUrl].filter(Boolean)],
        );
        for (const row of pendingMirror.rows) {
          if (!databaseTaskIds.includes(row.id)) databaseTaskIds.push(row.id);
        }
      } catch {}
    }
    if (databaseTaskIds.length) {
      try {
        await database.query(
          "DELETE FROM task_artifact_cleanup_jobs WHERE task_id = ANY($1::uuid[])",
          [databaseTaskIds],
        );
      } catch {}
      try {
        await database.query(
          "DELETE FROM task_deletion_records WHERE task_id = ANY($1::uuid[])",
          [databaseTaskIds],
        );
      } catch {}
      try { await database.query("DELETE FROM tasks WHERE id = ANY($1::uuid[])", [databaseTaskIds]); } catch {}
    }
    if (organizationId) {
      try { await database.query("DELETE FROM organizations WHERE id = $1", [organizationId]); } catch {}
    }
    if (ownerId) {
      try { await database.query("DELETE FROM users WHERE id = $1", [ownerId]); } catch {}
    }
    if (foreignId) {
      try { await database.query("DELETE FROM users WHERE id = $1", [foreignId]); } catch {}
    }
    await database.closePool().catch(() => {});
  }
  if (tasks) {
    for (const id of localTaskIds) {
      try { tasks.deleteTask(id); } catch {}
    }
  }
  process.chdir(previousCwd);
  if (previousQueueBackend === undefined) delete process.env.CLONER_QUEUE_BACKEND;
  else process.env.CLONER_QUEUE_BACKEND = previousQueueBackend;
  if (previousPrivateAllowlist === undefined) delete process.env.CLONER_PRIVATE_TARGET_URL_ALLOWLIST;
  else process.env.CLONER_PRIVATE_TARGET_URL_ALLOWLIST = previousPrivateAllowlist;
  const resolvedRoot = path.resolve(tempRoot);
  const resolvedTemp = path.resolve(os.tmpdir());
  if (
    path.dirname(resolvedRoot) === resolvedTemp &&
    path.basename(resolvedRoot).startsWith("cloner-task-deletion-ledger-")
  ) {
    fs.rmSync(resolvedRoot, { recursive: true, force: true });
  } else {
    throw new Error("refusing to remove unexpected deletion-ledger test directory");
  }
}

const failures = checks.filter((result) => !result.passed).length;
console.log(`\ntask deletion ledger: ${checks.length - failures} passed, ${failures} failed`);
process.exitCode = failures ? 1 : 0;
