#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-startup-readiness-"));
process.chdir(tempRoot);
process.env.PGHOST = "127.0.0.1";
process.env.PGPORT = "1"; // closed local port: exercises DB failure without touching a database

const serverSource = fs.readFileSync(path.join(repo, "src", "platform", "server.js"), "utf8");
const configValidation = serverSource.indexOf('assertEnv("api")');
const migrationStart = serverSource.indexOf("await migrate();");
const listenStart = serverSource.indexOf("server.listen(port");
assert.ok(configValidation >= 0 && migrationStart > configValidation, "API environment validation must run before migration or listen");
assert.ok(listenStart > migrationStart, "database migration attempt must finish before HTTP listen");
assert.ok(!serverSource.includes("migrate().catch("), "boot must not leave migration running in the background");

const compose = fs.readFileSync(path.join(repo, "docker-compose.prod.yml"), "utf8");
assert.match(compose, /http:\/\/127\.0\.0\.1:4180\/readyz/, "production healthcheck must use readiness");

const { startPlatform } = await import("../src/platform/server.js");
const { closePool } = await import("../src/database/client.js");
let started = null;
try {
  const productionKeys = [
    "NODE_ENV",
    "PGHOST",
    "PGPORT",
    "PGDATABASE",
    "PGUSER",
    "PGPASSWORD",
    "REDIS_URL",
    "CLONER_CREDENTIAL_ENCRYPTION_KEY",
    "CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS",
    "CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT",
    "PURGE_CREDS_ON_DONE",
  ];
  const savedProductionEnv = new Map(productionKeys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    NODE_ENV: "production",
    PGHOST: "127.0.0.1",
    PGPORT: "1",
    PGDATABASE: "cloner",
    PGUSER: "cloner",
    PGPASSWORD: "readiness-test-only",
    REDIS_URL: "redis://127.0.0.1:6379",
    CLONER_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64"),
  });
  delete process.env.CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS;
  delete process.env.CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT;
  delete process.env.PURGE_CREDS_ON_DONE;
  let unsafeStart = null;
  let startupError = null;
  try {
    unsafeStart = await startPlatform({ port: 0 });
  } catch (error) {
    startupError = error;
  } finally {
    for (const [key, value] of savedProductionEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  if (unsafeStart) {
    if (unsafeStart.wss) await new Promise((resolve) => unsafeStart.wss.close(resolve));
    if (unsafeStart.server?.listening) await new Promise((resolve) => unsafeStart.server.close(resolve));
  }
  assert.equal(unsafeStart, null, "native startup must refuse production before opening a listener");
  assert.match(String(startupError?.message || ""), /PURGE_CREDS_ON_DONE/);
  console.log("startup readiness: production API refuses missing credential purge before migration or listen");

  started = await startPlatform({ port: 0 });
  const base = `http://127.0.0.1:${started.port}`;
  const [live, ready] = await Promise.all([
    fetch(base + "/healthz"),
    fetch(base + "/readyz"),
  ]);
  assert.equal(live.status, 200, "liveness remains available while dependencies are down");
  assert.equal(ready.status, 503, "readiness remains false when PostgreSQL/migrations are unavailable");
  const body = await ready.json();
  assert.equal(body.ok, false);
  assert.equal(body.deps.db, false);
} finally {
  if (started?.wss) await new Promise((resolve) => started.wss.close(resolve));
  if (started?.server?.listening) await new Promise((resolve) => started.server.close(resolve));
  await closePool();
  process.chdir(repo);
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

console.log("startup readiness: migrations precede listen; liveness and readiness report dependency state");
