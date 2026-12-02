#!/usr/bin/env node
import assert from "node:assert/strict";
import {
  buildExpiredSessionCookieHeader,
  buildSessionCookieHeader,
} from "../src/auth/session-cookie.js";

const token = "a".repeat(64);
const productionCookie = buildSessionCookieHeader(token, { NODE_ENV: "production" });
assert.match(productionCookie, /^cloner_session=a{64};/);
assert.match(productionCookie, /; Path=\/; HttpOnly; SameSite=Strict;/);
assert.match(productionCookie, /; Max-Age=604800; Secure$/);

const productionClear = buildExpiredSessionCookieHeader({ NODE_ENV: "production" });
assert.equal(
  productionClear,
  "cloner_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Secure",
);

for (const env of [{}, { NODE_ENV: "development" }, { NODE_ENV: "test" }]) {
  assert.doesNotMatch(buildSessionCookieHeader(token, env), /;\s*Secure(?:;|$)/);
  assert.doesNotMatch(buildExpiredSessionCookieHeader(env), /;\s*Secure(?:;|$)/);
}

assert.throws(() => buildSessionCookieHeader("not-a-session-token", {}), /token is invalid/);
assert.throws(() => buildSessionCookieHeader(`${token}\r\nSet-Cookie: attacker=1`, {}), /token is invalid/);

console.log("session cookie policy: production issue/clear sets Secure; local modes remain usable; token header injection is rejected");
