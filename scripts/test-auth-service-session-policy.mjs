#!/usr/bin/env node
import assert from "node:assert/strict";
import { sessionFromJoinedRow } from "../src/auth/auth-service.js";

const active = {
  session_id: "session-active",
  user_id: "user-1",
  email: "active@example.test",
  role: "member",
  status: "active",
};
const disabled = { ...active, status: "disabled" };
const suspended = { ...active, status: "suspended" };

assert.deepEqual(sessionFromJoinedRow(active), {
  userId: "user-1",
  email: "active@example.test",
  role: "member",
  sessionId: "session-active",
});
assert.equal(sessionFromJoinedRow(disabled), null, "disabled accounts must not validate existing sessions");
assert.equal(sessionFromJoinedRow(suspended), null, "non-active accounts must not validate existing sessions");
assert.equal(sessionFromJoinedRow(null), null, "missing session rows remain unauthenticated");

console.log("auth session policy: active user accepted; disabled, suspended, and missing rows rejected");
