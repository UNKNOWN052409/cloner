#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { runFixtureExplorationJob } from "./lib/target-authorization-fixture.mjs";
import { sweep } from "../src/storage/artifact-lifecycle.js";

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-managed-artifact-"));
const ARTIFACTS_ROOT = path.join(TEMP_ROOT, "artifacts");
const savedEnv = {
  allowPrivate: process.env.CLONER_ALLOW_PRIVATE_TARGETS,
  browserPool: process.env.CLONER_BROWSER_POOL,
  retentionDays: process.env.RETENTION_DAYS,
};
const checks = [];
let server;

function check(name, passed, detail = "") {
  checks.push({ name, passed: Boolean(passed), detail });
  console.log(`${passed ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

try {
  process.env.CLONER_ALLOW_PRIVATE_TARGETS = "1";
  process.env.CLONER_BROWSER_POOL = "0";
  process.env.RETENTION_DAYS = "1";

  server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>Lifecycle fixture</title><main><h1>Lifecycle fixture</h1><p>synthetic page</p></main>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/`;
  const { jobId, artifactsDir, manifest } = await runFixtureExplorationJob({
    url: baseUrl,
    artifactsRoot: ARTIFACTS_ROOT,
    config: {
      policy: {
        budgets: {
          maxRoutes: 1,
          maxStatesPerPage: 1,
          maxTimePerPageMs: 15_000,
          maxTotalTimeMs: 45_000,
        },
      },
    },
  });

  const persisted = JSON.parse(fs.readFileSync(path.join(artifactsDir, "manifest.json"), "utf8"));
  const lifecycle = persisted.lifecycle;
  check(
    "exploration writes a managed lifecycle header before job completion",
    manifest.lifecycle?.managedLegacy === true &&
      lifecycle?.managedLegacy === true &&
      lifecycle.jobId === jobId &&
      lifecycle.lifecycleState === "active",
    JSON.stringify(lifecycle || null),
  );
  check(
    "completed legacy-path artifacts receive the configured expiry",
    Date.parse(lifecycle?.expiresAt) - Date.parse(lifecycle?.createdAt) === 86_400_000,
    `created=${lifecycle?.createdAt}, expires=${lifecycle?.expiresAt}`,
  );

  const orgId = "org-managed-fixture";
  const orgRun = await runFixtureExplorationJob({
    url: baseUrl,
    artifactsRoot: ARTIFACTS_ROOT,
    orgId,
    config: {
      policy: {
        budgets: {
          maxRoutes: 1,
          maxStatesPerPage: 1,
          maxTimePerPageMs: 15_000,
          maxTotalTimeMs: 45_000,
        },
      },
    },
  });
  const expectedOrgArtifactsDir = path.join(ARTIFACTS_ROOT, orgId, orgRun.jobId);
  const orgManifest = JSON.parse(fs.readFileSync(path.join(orgRun.artifactsDir, "manifest.json"), "utf8"));
  const orgLifecycle = orgManifest.lifecycle;
  check(
    "organization pipeline writes evidence under artifacts/<orgId>/<jobId>",
    orgRun.artifactsDir === expectedOrgArtifactsDir &&
      orgLifecycle?.orgId === orgId &&
      orgLifecycle.jobId === orgRun.jobId &&
      orgLifecycle.managedLegacy !== true,
    JSON.stringify({ artifactsDir: orgRun.artifactsDir, lifecycle: orgLifecycle }),
  );
  check(
    "organization pipeline output uses an active, expiring org-scope lifecycle marker",
    orgLifecycle?.lifecycleState === "active" &&
      orgLifecycle?.retentionClass === "completed" &&
      Date.parse(orgLifecycle?.expiresAt) - Date.parse(orgLifecycle?.createdAt) === 86_400_000,
    JSON.stringify(orgLifecycle || null),
  );

  const userId = "user-managed-fixture";
  const userRun = await runFixtureExplorationJob({
    url: baseUrl,
    artifactsRoot: ARTIFACTS_ROOT,
    userId,
    config: {
      policy: {
        budgets: {
          maxRoutes: 1,
          maxStatesPerPage: 1,
          maxTimePerPageMs: 15_000,
          maxTotalTimeMs: 45_000,
        },
      },
    },
  });
  const expectedUserArtifactsDir = path.join(ARTIFACTS_ROOT, "users", userId, userRun.jobId);
  const userManifest = JSON.parse(fs.readFileSync(path.join(userRun.artifactsDir, "manifest.json"), "utf8"));
  const userLifecycle = userManifest.lifecycle;
  check(
    "authenticated personal pipeline writes evidence under artifacts/users/<userId>/<jobId>",
    userRun.artifactsDir === expectedUserArtifactsDir &&
      userLifecycle?.userId === userId &&
      userLifecycle?.jobId === userRun.jobId &&
      userLifecycle?.managedUser === true &&
      userLifecycle?.managedLegacy !== true,
    JSON.stringify({ artifactsDir: userRun.artifactsDir, lifecycle: userLifecycle }),
  );
  check(
    "personal pipeline output has an active, expiring user-scope lifecycle marker",
    userLifecycle?.lifecycleState === "active" &&
      userLifecycle?.retentionClass === "completed" &&
      Date.parse(userLifecycle?.expiresAt) - Date.parse(userLifecycle?.createdAt) === 86_400_000,
    JSON.stringify(userLifecycle || null),
  );

  const oldLegacyDir = path.join(ARTIFACTS_ROOT, "old-unmanaged-job");
  fs.mkdirSync(oldLegacyDir, { recursive: true });
  fs.writeFileSync(path.join(oldLegacyDir, "manifest.json"), JSON.stringify({
    lifecycle: {
      jobId: "old-unmanaged-job",
      retentionClass: "temp",
      lifecycleState: "active",
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    },
  }));
  fs.writeFileSync(path.join(oldLegacyDir, "user-evidence.txt"), "preserve unmanaged legacy data");

  const sessionFile = path.join(artifactsDir, "auth", "session.json");
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, "synthetic-session-fixture");
  const projectDir = `${artifactsDir}-project`;
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, "index.html"), "synthetic generated project");
  const orgSessionFile = path.join(orgRun.artifactsDir, "auth", "session.json");
  fs.mkdirSync(path.dirname(orgSessionFile), { recursive: true });
  fs.writeFileSync(orgSessionFile, "synthetic-org-session-fixture");
  const orgProjectDir = `${orgRun.artifactsDir}-project`;
  fs.mkdirSync(orgProjectDir, { recursive: true });
  fs.writeFileSync(path.join(orgProjectDir, "index.html"), "synthetic org generated project");
  const userSessionFile = path.join(userRun.artifactsDir, "auth", "session.json");
  fs.mkdirSync(path.dirname(userSessionFile), { recursive: true });
  fs.writeFileSync(userSessionFile, "synthetic-user-session-fixture");
  const userProjectDir = `${userRun.artifactsDir}-project`;
  fs.mkdirSync(userProjectDir, { recursive: true });
  fs.writeFileSync(path.join(userProjectDir, "index.html"), "synthetic user generated project");
  const expirationClock = Math.max(
    Date.parse(lifecycle.expiresAt),
    Date.parse(orgLifecycle.expiresAt),
    Date.parse(userLifecycle.expiresAt),
  ) + 1;
  const result = sweep({ base: TEMP_ROOT, clock: expirationClock, execute: true });
  check(
    "default sweep removes expired legacy and organization job artifacts with their sessions and projects",
    result.executed.some((item) => item.scope === "managed-legacy" && item.jobId === jobId) &&
      result.executed.some((item) => item.scope === "org" && item.jobId === orgRun.jobId && item.orgId === orgId) &&
      result.executed.some((item) => item.scope === "user" && item.jobId === userRun.jobId && item.userId === userId) &&
      !fs.existsSync(artifactsDir) &&
      !fs.existsSync(sessionFile) &&
      !fs.existsSync(projectDir) &&
      !fs.existsSync(orgRun.artifactsDir) &&
      !fs.existsSync(orgSessionFile) &&
      !fs.existsSync(orgProjectDir) &&
      !fs.existsSync(userRun.artifactsDir) &&
      !fs.existsSync(userSessionFile) &&
      !fs.existsSync(userProjectDir),
    JSON.stringify(result.executed),
  );
  check(
    "default sweep preserves expired unmanaged legacy artifacts",
    fs.existsSync(path.join(oldLegacyDir, "user-evidence.txt")) &&
      result.legacyUntouched.includes(oldLegacyDir),
  );
} catch (error) {
  check("managed artifact lifecycle test setup completed", false, error?.message || String(error));
} finally {
  if (savedEnv.allowPrivate === undefined) delete process.env.CLONER_ALLOW_PRIVATE_TARGETS;
  else process.env.CLONER_ALLOW_PRIVATE_TARGETS = savedEnv.allowPrivate;
  if (savedEnv.browserPool === undefined) delete process.env.CLONER_BROWSER_POOL;
  else process.env.CLONER_BROWSER_POOL = savedEnv.browserPool;
  if (savedEnv.retentionDays === undefined) delete process.env.RETENTION_DAYS;
  else process.env.RETENTION_DAYS = savedEnv.retentionDays;

  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  const resolvedRoot = path.resolve(TEMP_ROOT);
  const resolvedTemp = path.resolve(os.tmpdir());
  if (
    path.dirname(resolvedRoot) === resolvedTemp &&
    path.basename(resolvedRoot).startsWith("cloner-managed-artifact-")
  ) {
    fs.rmSync(resolvedRoot, { recursive: true, force: true });
  } else {
    throw new Error("refusing to remove unexpected managed-artifact test directory");
  }
}

const failures = checks.filter((result) => !result.passed);
console.log(`\nRESULT: ${failures.length ? `FAIL (${failures.length}/${checks.length} failed)` : `PASS (${checks.length} checks passed)`}`);
if (failures.length) process.exitCode = 1;
