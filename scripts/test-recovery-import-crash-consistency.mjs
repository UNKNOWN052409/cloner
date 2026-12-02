#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import express from "express";
import {
  createRecoveryRouter,
  importRecoveryPackage,
  loadRecoveryShell,
  recoveryDir,
  recoveryTransactionPath,
  reconcileRecoveryImportLocked,
  saveRecoveryShell,
  withRecoveryImportLock,
} from "../src/platform/session-recovery.js";
import { closePool, query } from "../src/database/client.js";
import { registerUser } from "../src/auth/auth-service.js";
import {
  addOrgMember,
  createOrganization,
  removeOrgMember,
} from "../src/database/tenant-repository.js";
import { buildContext, writeContextJson } from "../src/platform/export-context.js";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(import.meta.url);
const results = [];
const check = (name, ok, detail = "") => {
  results.push(Boolean(ok));
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

function q(value) {
  return String(value).replace(/'/g, "''");
}

async function createZip(sourceDir, zipPath) {
  if (process.platform === "win32") {
    await execFileAsync("powershell", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Compress-Archive -Path '${q(sourceDir)}\\*' -DestinationPath '${q(zipPath)}' -Force`,
    ], { windowsHide: true, timeout: 120_000 });
    return;
  }
  await execFileAsync("zip", ["-q", "-r", zipPath, "."], {
    cwd: sourceDir,
    timeout: 120_000,
  });
}

function findJobId(base) {
  const directory = recoveryDir(base);
  let names = [];
  try { names = fs.readdirSync(directory); } catch {}
  const record = names.find((name) =>
    name.endsWith(".txn") || name.endsWith(".txn.tmp") || name.endsWith(".json"));
  return record?.replace(/\.(?:txn\.tmp|txn|json)$/, "") || null;
}

function importState(base, jobId) {
  const transaction = recoveryTransactionPath(jobId, base);
  const journal = fs.existsSync(transaction)
    ? JSON.parse(fs.readFileSync(transaction, "utf8"))
    : null;
  const shell = loadRecoveryShell(jobId, base);
  const stagingRoot = path.join(base, "artifacts", ".recovery-staging");
  let stagedDirectory = null;
  try {
    stagedDirectory = journal?.stagingDir || fs.readdirSync(stagingRoot)
      .map((name) => path.join(stagingRoot, name))
      .find((candidate) => fs.lstatSync(candidate).isDirectory());
  } catch {}
  const stagingDir = journal?.stagingDir || stagedDirectory;
  const artifactsDir = journal?.artifactsDir || shell?.artifactsDir || path.join(base, "artifacts", jobId);
  const projectDir = journal?.projectDir || shell?.projectDir || `${artifactsDir}-project`;
  return {
    transaction,
    journal,
    shell,
    stagingDir,
    artifactsDir,
    projectDir,
    projectSource: stagingDir ? path.join(stagingDir, "project") : null,
    contextInStaging: stagingDir ? path.join(stagingDir, "context.json") : null,
    manifest: fs.existsSync(path.join(artifactsDir, "manifest.json"))
      ? JSON.parse(fs.readFileSync(path.join(artifactsDir, "manifest.json"), "utf8"))
      : null,
  };
}

function assertCommittedState(base, jobId, ownerId = "crash-fixture-owner", orgId = null) {
  const state = importState(base, jobId);
  const registry = recoveryDir(base);
  const shells = fs.readdirSync(registry).filter((name) => name === `${jobId}.json`);
  const manifestFile = path.join(state.artifactsDir, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  return Boolean(
    state.shell &&
    state.shell.jobId === jobId &&
    state.shell.owner?.userId === ownerId &&
    state.shell.owner?.orgId === orgId &&
    state.shell.projectRestored === true &&
    fs.existsSync(path.join(state.artifactsDir, "pages", "capture.html")) &&
    !fs.existsSync(path.join(state.artifactsDir, "context.json")) &&
    fs.existsSync(path.join(state.projectDir, "index.html")) &&
    manifest.jobId === jobId &&
    manifest.lifecycle?.jobId === jobId &&
    manifest.lifecycle?.recoveredFrom === "source-fixture" &&
    !fs.existsSync(state.transaction) &&
    shells.length === 1 &&
    (!state.stagingDir || !fs.existsSync(state.stagingDir)) &&
    (() => {
      try {
        return fs.readdirSync(path.join(base, "artifacts", ".recovery-staging"))
          .every((name) => !name.startsWith("import-"));
      } catch { return true; }
    })()
  );
}

async function childImport(zipPath, base, failpoint, { ownerId = "crash-fixture-owner", orgId = null } = {}) {
  return spawnSync(process.execPath, [
    scriptPath,
    "--child-import",
    zipPath,
    base,
    ownerId,
    orgId || "",
  ], {
    env: {
      ...process.env,
      NODE_ENV: "test",
      CLONER_RECOVERY_TEST_FAILPOINT: failpoint,
    },
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
  });
}

function makeFixtureAuth(userId = null) {
  return (req, res, next) => {
    const resolvedUserId = userId || req.get("x-fixture-user");
    if (!resolvedUserId) return res.status(401).json({ error: "authentication required" });
    req.userId = resolvedUserId;
    req.userRole = "user";
    return next();
  };
}

async function startFixtureRouter(base, userId = null) {
  const app = express();
  app.use("/recovery", createRecoveryRouter({
    base,
    authRequired: makeFixtureAuth(userId),
  }));
  const server = await new Promise((resolve, reject) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    listening.once("error", reject);
  });
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    async request(method, route, identity = userId) {
      const headers = {};
      if (identity) headers["x-fixture-user"] = identity;
      const response = await fetch(`${origin}/recovery${route}`, { method, headers });
      let body = null;
      try { body = await response.json(); } catch {}
      return { status: response.status, body };
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function childRouteGet(base, jobId, userId) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      scriptPath,
      "--child-route-get",
      base,
      jobId,
      userId,
    ], {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => child.kill(), 45_000);
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      if (code !== 0) {
        reject(new Error(`route child failed (${signal || code}): ${stderr.slice(0, 500)}`));
        return;
      }
      try { resolve(JSON.parse(stdout.trim())); }
      catch { reject(new Error(`route child returned invalid JSON: ${stdout.slice(0, 500)} ${stderr.slice(0, 300)}`)); }
    });
  });
}

function hashTree(root) {
  const digest = crypto.createHash("sha256");
  const visit = (directory, relative = "") => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const fullPath = path.join(directory, entry.name);
      const name = path.posix.join(relative.split(path.sep).join("/"), entry.name);
      digest.update(name);
      if (entry.isSymbolicLink()) {
        digest.update(`symlink:${fs.readlinkSync(fullPath)}`);
      } else if (entry.isDirectory()) {
        digest.update("directory");
        visit(fullPath, path.join(relative, entry.name));
      } else if (entry.isFile()) {
        digest.update("file");
        digest.update(fs.readFileSync(fullPath));
      } else {
        digest.update("other");
      }
    }
  };
  visit(root);
  return digest.digest("hex");
}

async function runChildMode() {
  const mode = process.argv[2];
  if (mode === "--child-import") {
    const [, , , zipPath, base, ownerId = "crash-fixture-owner", orgId = ""] = process.argv;
    try {
      await importRecoveryPackage({
        zipPath,
        base,
        owner: { userId: ownerId },
        orgId: orgId || null,
        clock: Date.parse("2026-11-29T00:00:00.000Z"),
      });
      process.exitCode = 2;
    } catch (error) {
      console.error(String(error?.stack || error));
      process.exitCode = 1;
    }
    return true;
  }
  if (mode === "--child-route-get") {
    const [, , , base, jobId, userId] = process.argv;
    let routes;
    try {
      routes = await startFixtureRouter(base, userId);
      const response = await routes.request("GET", `/${encodeURIComponent(jobId)}`);
      process.stdout.write(`${JSON.stringify(response)}\n`);
      process.exitCode = response.status === 200 ? 0 : 1;
    } catch (error) {
      console.error(String(error?.stack || error));
      process.exitCode = 1;
    } finally {
      await routes?.close();
      await closePool();
    }
    return true;
  }
  if (mode === "--child-shell-update") {
    const [, , , base, jobId] = process.argv;
    try {
      const shell = loadRecoveryShell(jobId, base);
      if (!shell) throw new Error("fixture shell was not found");
      shell.status = "resuming";
      shell.history.push({ at: "2026-11-29T00:00:01.000Z", event: "test update" });
      saveRecoveryShell(shell, base, { testFailpoint: "shell-update-temp-written" });
      process.exitCode = 2;
    } catch (error) {
      console.error(String(error?.stack || error));
      process.exitCode = 1;
    }
    return true;
  }
  return false;
}

if (await runChildMode()) {
  // Child processes intentionally terminate at a failpoint before normal cleanup.
} else {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-recovery-crash-"));
  const fixtureUserIds = [];
  const fixtureOrgIds = [];
  try {
    const packageRoot = path.join(testRoot, "package");
    const sourceArtifacts = path.join(testRoot, "source-artifacts");
    const sourceProject = path.join(testRoot, "source-project");
    fs.mkdirSync(path.join(sourceArtifacts, "pages"), { recursive: true });
    fs.mkdirSync(sourceProject, { recursive: true });
    fs.mkdirSync(packageRoot, { recursive: true });
    fs.writeFileSync(path.join(sourceArtifacts, "manifest.json"), JSON.stringify({
      jobId: "source-fixture",
      originalUrl: "https://example.test/",
      status: "completed",
      pages: [],
    }, null, 2));
    fs.writeFileSync(path.join(sourceArtifacts, "pages", "capture.html"),
      "<!doctype html><title>recovery fixture</title>");
    fs.writeFileSync(path.join(sourceProject, "index.html"),
      "<!doctype html><title>recovery project</title>");
    const built = buildContext({
      artifactsDir: sourceArtifacts,
      projectDir: sourceProject,
      clock: Date.parse("2026-11-29T00:00:00.000Z"),
    });
    if (built.partialState.reconstruction.completed !== true) {
      throw new Error("crash fixture context did not record a restored project");
    }
    fs.cpSync(sourceArtifacts, packageRoot, { recursive: true });
    fs.cpSync(sourceProject, path.join(packageRoot, "project"), { recursive: true });
    const zipPath = path.join(testRoot, "recovery-package.zip");
    writeContextJson({
      artifactsDir: sourceArtifacts,
      projectDir: sourceProject,
      staging: packageRoot,
      clock: Date.parse("2026-11-29T00:00:00.000Z"),
    });
    await createZip(packageRoot, zipPath);

    const failpoints = [
      "journal-temp-created",
      "journal-published",
      "project-promoted",
      "artifact-promoted",
      "manifest-written",
      "lifecycle-temp-written",
      "lifecycle-written",
      "shell-installed",
      "journal-removed",
    ];
    for (const failpoint of failpoints) {
      const base = path.join(testRoot, `case-${failpoint}`);
      fs.mkdirSync(base, { recursive: true });
      const child = await childImport(zipPath, base, failpoint);
      check(`${failpoint} child stops at the requested crash boundary`,
        child.status === 73,
        child.status === 73 ? "" : (child.stderr || child.error?.message || `exit=${child.status}`).slice(0, 220));

      const jobId = findJobId(base);
      if (!jobId) {
        check(`${failpoint} leaves a discoverable transaction identity`, false);
        continue;
      }
      const state = importState(base, jobId);
      if (failpoint === "journal-temp-created") {
        const temporary = `${state.transaction}.tmp`;
        check("pre-publication crash leaves only staging and a private journal temp",
          fs.existsSync(temporary) &&
          !fs.existsSync(state.transaction) &&
          !fs.existsSync(state.artifactsDir) &&
          !fs.existsSync(state.projectDir) &&
          !state.shell &&
          Boolean(state.stagingDir && fs.existsSync(state.stagingDir)));
        fs.rmSync(base, { recursive: true, force: true });
        continue;
      }

      check(`${failpoint} leaves either a valid journal or a committed shell`,
        fs.existsSync(state.transaction) || Boolean(state.shell));
      if (failpoint === "project-promoted") {
        check("project promotion is individually recoverable",
          state.projectSource !== null &&
          !fs.existsSync(state.projectSource) &&
          fs.existsSync(path.join(state.projectDir, "index.html")) &&
          Boolean(state.journal));
      }
      if (failpoint === "artifact-promoted") {
        check("artifact promotion is individually recoverable",
          !fs.existsSync(state.stagingDir) &&
          fs.existsSync(state.artifactsDir) &&
          fs.existsSync(state.transaction));
      }
      if (failpoint === "manifest-written") {
        check("manifest re-key crash leaves a parseable manifest before lifecycle",
          state.manifest?.jobId === jobId &&
          state.manifest?.lifecycle?.jobId !== jobId);
      }
      if (failpoint === "lifecycle-temp-written") {
        check("lifecycle temp crash preserves the prior parseable manifest",
          state.manifest?.jobId === jobId &&
          state.manifest?.lifecycle?.jobId !== jobId &&
          fs.existsSync(path.join(state.artifactsDir, ".manifest.recovery.tmp")));
      }
      if (failpoint === "shell-installed") {
        check("shell-installed crash leaves both shell and journal for safe cleanup",
          Boolean(state.shell) && fs.existsSync(state.transaction));
      }

      if (failpoint !== "journal-removed") {
        const recovered = await withRecoveryImportLock(jobId, () =>
          reconcileRecoveryImportLocked(jobId, base));
        check(`${failpoint} restart reconciliation commits one consistent import`,
          recovered?.jobId === jobId && assertCommittedState(base, jobId));
      } else {
        check("journal-removed crash already has a committed consistent import",
          assertCommittedState(base, jobId));
      }
      fs.rmSync(base, { recursive: true, force: true });
    }

    const emailSuffix = crypto.randomBytes(8).toString("hex");
    const fixturePassword = crypto.randomBytes(18).toString("hex");
    const ownerUser = await registerUser(`recovery-crash-owner-${emailSuffix}@example.test`, fixturePassword);
    const otherUser = await registerUser(`recovery-crash-other-${emailSuffix}@example.test`, fixturePassword);
    fixtureUserIds.push(ownerUser.id, otherUser.id);

    const unauthorizedBase = path.join(testRoot, "route-unauthorized");
    fs.mkdirSync(unauthorizedBase, { recursive: true });
    const unauthorizedChild = await childImport(zipPath, unauthorizedBase, "journal-published", {
      ownerId: ownerUser.id,
    });
    const unauthorizedJobId = findJobId(unauthorizedBase);
    const unauthorizedRoutes = await startFixtureRouter(unauthorizedBase);
    try {
      const beforeDeniedRequests = hashTree(unauthorizedBase);
      const deniedGet = await unauthorizedRoutes.request("GET", `/${encodeURIComponent(unauthorizedJobId)}`, otherUser.id);
      const deniedList = await unauthorizedRoutes.request("GET", "/", otherUser.id);
      const deniedResume = await unauthorizedRoutes.request("POST", `/${encodeURIComponent(unauthorizedJobId)}/resume`, otherUser.id);
      check("foreign personal GET, list, and resume remain not-found without changing journal or artifact bytes",
        unauthorizedChild.status === 73 &&
        deniedGet.status === 404 &&
        deniedList.status === 200 &&
        Array.isArray(deniedList.body) &&
        deniedList.body.length === 0 &&
        deniedResume.status === 404 &&
        hashTree(unauthorizedBase) === beforeDeniedRequests &&
        fs.existsSync(recoveryTransactionPath(unauthorizedJobId, unauthorizedBase)));

      const authorizedGet = await unauthorizedRoutes.request("GET", `/${encodeURIComponent(unauthorizedJobId)}`, ownerUser.id);
      check("authorized GET reconciles a pending personal import with the existing shell response shape",
        authorizedGet.status === 200 &&
        authorizedGet.body?.jobId === unauthorizedJobId &&
        authorizedGet.body?.status === "recoverable" &&
        !Object.hasOwn(authorizedGet.body || {}, "context") &&
        assertCommittedState(unauthorizedBase, unauthorizedJobId, ownerUser.id));
    } finally {
      await unauthorizedRoutes.close();
    }

    const listBase = path.join(testRoot, "route-authorized-list");
    fs.mkdirSync(listBase, { recursive: true });
    const listChild = await childImport(zipPath, listBase, "journal-published", {
      ownerId: ownerUser.id,
    });
    const listJobId = findJobId(listBase);
    const listRoutes = await startFixtureRouter(listBase, ownerUser.id);
    try {
      const listed = await listRoutes.request("GET", "/");
      check("authorized list discovers and reconciles a transaction-only import",
        listChild.status === 73 &&
        listed.status === 200 &&
        listed.body.some((shell) => shell.jobId === listJobId) &&
        assertCommittedState(listBase, listJobId, ownerUser.id));
    } finally {
      await listRoutes.close();
    }

    const organization = await createOrganization({
      name: `Recovery crash fixture ${emailSuffix}`,
      slug: `recovery-crash-${emailSuffix}`,
      ownerUserId: ownerUser.id,
    });
    fixtureOrgIds.push(organization.id);
    await addOrgMember(organization.id, otherUser.id, "member");
    const organizationBase = path.join(testRoot, "route-revoked-org");
    fs.mkdirSync(organizationBase, { recursive: true });
    const organizationChild = await childImport(zipPath, organizationBase, "journal-published", {
      ownerId: ownerUser.id,
      orgId: organization.id,
    });
    const organizationJobId = findJobId(organizationBase);
    await removeOrgMember(organization.id, otherUser.id);
    const organizationRoutes = await startFixtureRouter(organizationBase);
    try {
      const beforeRevokedRequests = hashTree(organizationBase);
      const revokedGet = await organizationRoutes.request("GET", `/${encodeURIComponent(organizationJobId)}`, otherUser.id);
      const revokedList = await organizationRoutes.request("GET", "/", otherUser.id);
      const revokedResume = await organizationRoutes.request("POST", `/${encodeURIComponent(organizationJobId)}/resume`, otherUser.id);
      check("revoked organization member cannot discover or reconcile an org import",
        organizationChild.status === 73 &&
        revokedGet.status === 404 &&
        revokedList.status === 200 &&
        Array.isArray(revokedList.body) &&
        !revokedList.body.some((shell) => shell.jobId === organizationJobId) &&
        revokedResume.status === 404 &&
        hashTree(organizationBase) === beforeRevokedRequests &&
        fs.existsSync(recoveryTransactionPath(organizationJobId, organizationBase)));

      const ownerGet = await organizationRoutes.request("GET", `/${encodeURIComponent(organizationJobId)}`, ownerUser.id);
      check("current organization owner can reconcile the same pending import",
        ownerGet.status === 200 &&
        ownerGet.body?.jobId === organizationJobId &&
        assertCommittedState(organizationBase, organizationJobId, ownerUser.id, organization.id));
    } finally {
      await organizationRoutes.close();
    }

    const concurrentBase = path.join(testRoot, "route-concurrent");
    fs.mkdirSync(concurrentBase, { recursive: true });
    const concurrentImport = await childImport(zipPath, concurrentBase, "journal-published", {
      ownerId: ownerUser.id,
    });
    const concurrentJobId = findJobId(concurrentBase);
    let concurrentResponses = [];
    try {
      concurrentResponses = await Promise.all([
        childRouteGet(concurrentBase, concurrentJobId, ownerUser.id),
        childRouteGet(concurrentBase, concurrentJobId, ownerUser.id),
      ]);
    } catch (error) {
      check("two child route processes reconcile one pending import", false, String(error?.message || error).slice(0, 260));
    }
    check("concurrent child route processes return one consistent committed shell",
      concurrentImport.status === 73 &&
      concurrentResponses.length === 2 &&
      concurrentResponses.every((response) =>
        response.status === 200 && response.body?.jobId === concurrentJobId) &&
      assertCommittedState(concurrentBase, concurrentJobId, ownerUser.id));

    const reaperBase = path.join(testRoot, "route-reaper");
    fs.mkdirSync(recoveryDir(reaperBase), { recursive: true });
    const staleTempIds = Array.from({ length: 35 }, (_, index) =>
      `reap-${emailSuffix}-${String(index).padStart(2, "0")}`);
    for (const jobId of staleTempIds) {
      fs.writeFileSync(`${recoveryTransactionPath(jobId, reaperBase)}.tmp`, "partial journal");
    }
    const reaperRoutes = await startFixtureRouter(reaperBase, ownerUser.id);
    try {
      const firstReap = await reaperRoutes.request("GET", "/");
      const remainingAfterFirst = staleTempIds
        .filter((jobId) => fs.existsSync(`${recoveryTransactionPath(jobId, reaperBase)}.tmp`));
      check("authenticated list reaper removes at most 32 safe stale journal temps per request",
        firstReap.status === 200 &&
        remainingAfterFirst.length === 3);

      const secondReap = await reaperRoutes.request("GET", "/");
      check("a later authenticated list reaps the remaining safe journal temps",
        secondReap.status === 200 &&
        staleTempIds.every((jobId) =>
          !fs.existsSync(`${recoveryTransactionPath(jobId, reaperBase)}.tmp`)));

      const lockedJobId = `reap-locked-${emailSuffix}`;
      const lockedTemp = `${recoveryTransactionPath(lockedJobId, reaperBase)}.tmp`;
      fs.writeFileSync(lockedTemp, "writer still owns this temp");
      let tempSurvivedActiveLock = false;
      await withRecoveryImportLock(lockedJobId, async () => {
        const whileLocked = await reaperRoutes.request("GET", "/");
        tempSurvivedActiveLock = whileLocked.status === 200 && fs.existsSync(lockedTemp);
      });
      const afterLock = await reaperRoutes.request("GET", "/");
      check("reaper skips an active writer lock and removes the temp after the lock is released",
        tempSurvivedActiveLock &&
        afterLock.status === 200 &&
        !fs.existsSync(lockedTemp));
    } finally {
      await reaperRoutes.close();
    }

    const shellBase = path.join(testRoot, "shell-update");
    const shellId = `rec-shell-${crypto.randomBytes(8).toString("hex")}`;
    fs.mkdirSync(shellBase, { recursive: true });
    const shell = {
      jobId: shellId,
      kind: "recovery-shell",
      status: "recoverable",
      owner: { userId: "crash-fixture-owner", orgId: null },
      orgId: null,
      artifactsDir: path.join(shellBase, "artifacts", shellId),
      projectDir: path.join(shellBase, "artifacts", `${shellId}-project`),
      projectRestored: false,
      createdAt: "2026-11-29T00:00:00.000Z",
      history: [{ at: "2026-11-29T00:00:00.000Z", event: "initial" }],
    };
    saveRecoveryShell(shell, shellBase);
    const shellFile = path.join(recoveryDir(shellBase), `${shellId}.json`);
    const before = fs.readFileSync(shellFile);
    const shellChild = spawnSync(process.execPath, [
      scriptPath,
      "--child-shell-update",
      shellBase,
      shellId,
    ], {
      env: {
        ...process.env,
        NODE_ENV: "test",
        CLONER_RECOVERY_TEST_FAILPOINT: "shell-update-temp-written",
      },
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 1_000_000,
      windowsHide: true,
    });
    const after = fs.readFileSync(shellFile);
    const shellTemps = fs.readdirSync(recoveryDir(shellBase))
      .filter((name) => name.startsWith(`${shellId}.json.`) && name.endsWith(".tmp"));
    check("shell update child exits after the complete temp write",
      shellChild.status === 73,
      shellChild.status === 73 ? "" : (shellChild.stderr || shellChild.error?.message || `exit=${shellChild.status}`).slice(0, 220));
    check("interrupted shell update preserves the prior complete record byte-for-byte",
      before.equals(after) &&
      JSON.parse(after.toString("utf8")).status === "recoverable" &&
      shellTemps.length === 1);
    for (const temp of shellTemps) fs.rmSync(path.join(recoveryDir(shellBase), temp), { force: true });
    fs.rmSync(shellBase, { recursive: true, force: true });
  } catch (error) {
    console.error(error);
    results.push(false);
  } finally {
    if (fixtureOrgIds.length) {
      try { await query("DELETE FROM organizations WHERE id = ANY($1::uuid[])", [fixtureOrgIds]); } catch {}
    }
    if (fixtureUserIds.length) {
      try { await query("DELETE FROM users WHERE id = ANY($1::uuid[])", [fixtureUserIds]); } catch {}
    }
    await closePool();
    fs.rmSync(testRoot, { recursive: true, force: true });
  }

  console.log(`\n${results.filter(Boolean).length}/${results.length} recovery crash-consistency checks passed`);
  if (results.some((result) => !result)) process.exitCode = 1;
}
