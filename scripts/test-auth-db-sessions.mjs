#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";

const databaseName = process.env.PGDATABASE || "";
if (
  process.env.CLONER_TEST_DATABASE !== "1" ||
  !/^cloner_test_[a-z0-9_]+$/i.test(databaseName)
) {
  console.error(
    "REFUSED: set CLONER_TEST_DATABASE=1 and PGDATABASE to a cloner_test_* database.",
  );
  process.exit(2);
}

const { migrateForwardOnly } = await import("../src/config-schema.js");
const database = await import("../src/database/client.js");
const auth = await import("../src/auth/auth-service.js");
const results = [];
let userId = null;

function check(name, condition, detail = "") {
  results.push({ name, passed: Boolean(condition) });
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

try {
  const migration = await migrateForwardOnly();
  check(
    "all forward-only migrations apply to a fresh test database",
    migration.appliedBefore.length === 0 &&
      migration.appliedNow.length === migration.files.length,
    `${migration.appliedNow.length} newly applied / ${migration.files.length} total`,
  );

  const suffix = crypto.randomBytes(12).toString("hex");
  const email = `session-policy-${suffix}@example.invalid`;
  const testPassword = `T-${crypto.randomBytes(18).toString("hex")}!`;
  const user = await auth.registerUser(email, testPassword);
  userId = user.id;

  const one = await auth.loginUser(email, testPassword);
  check(
    "database-backed session validates before revocation",
    (await auth.validateSession(one.token))?.userId === userId,
  );
  await auth.revokeSession(one.token);
  check(
    "revoked session is rejected by a fresh database lookup",
    (await auth.validateSession(one.token)) === null,
  );

  const two = await auth.loginUser(email, testPassword);
  const three = await auth.loginUser(email, testPassword);
  await auth.revokeAllSessions(userId);
  check(
    "revoke-all invalidates every active session in PostgreSQL",
    (await auth.validateSession(two.token)) === null &&
      (await auth.validateSession(three.token)) === null,
  );

  const four = await auth.loginUser(email, testPassword);
  await database.query("UPDATE users SET status = 'disabled' WHERE id = $1", [userId]);
  check(
    "disabled account invalidates an otherwise active database session",
    (await auth.validateSession(four.token)) === null,
  );
} catch (error) {
  results.push({ name: "integration setup and execution", passed: false });
  console.error(`FAIL  integration setup and execution — ${String(error?.stack || error).slice(0, 1200)}`);
} finally {
  if (userId) {
    try {
      const deleted = await database.query("DELETE FROM users WHERE id = $1 RETURNING id", [userId]);
      const remaining = await database.query(
        "SELECT count(*)::int AS sessions FROM sessions WHERE user_id = $1",
        [userId],
      );
      check(
        "test user and its sessions are removed after the integration checks",
        deleted.rowCount === 1 && remaining.rows[0].sessions === 0,
      );
    } catch (error) {
      results.push({ name: "test user cleanup", passed: false });
      console.error(`FAIL  test user cleanup — ${String(error.message).slice(0, 300)}`);
    }
  }
  await database.closePool().catch(() => {});
}

const passed = results.filter((result) => result.passed).length;
const failed = results.length - passed;
console.log(`\nauth DB session integration: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
