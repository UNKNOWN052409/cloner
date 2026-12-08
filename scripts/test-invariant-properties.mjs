import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { resolveStateScrollBudget } from "../src/exploration/state-scroll-budget.js";
import { buildSessionCookieHeader, buildExpiredSessionCookieHeader } from "../src/auth/session-cookie.js";
import { safeCssValue } from "../src/security/css-value.js";
import { isSensitiveReplicaPath } from "../src/security/sensitive-artifact.js";
import { resolveArtifactInputPath, resolveContainedPath } from "../src/security/artifact-input.js";
import { sealCredentialPayload, openCredentialPayloadWithMetadata, CREDENTIAL_FIELDS } from "../src/security/credential-envelope.js";

const seed = Number(process.env.PROPERTY_SEED || 20261207);
const numRuns = Number(process.env.PROPERTY_RUNS || 1000);
const results = [];
function property(name, arbitrary, predicate) {
  fc.assert(fc.property(arbitrary, predicate), { seed, numRuns, verbose: true });
  results.push({ name, seed, numRuns, passed: true });
}
const key = "12".repeat(32);
const nextKey = "34".repeat(32);
const token = fc.array(fc.integer({ min: 0, max: 15 }), { minLength: 64, maxLength: 64 }).map((digits) => digits.map((n) => n.toString(16)).join(""));

property("session headers cannot inject another header; issue/clear attributes agree", fc.tuple(token, fc.boolean()), ([value, production]) => {
  const env = production ? { NODE_ENV: "production" } : { NODE_ENV: "test" };
  const issued = buildSessionCookieHeader(value, env);
  const expired = buildExpiredSessionCookieHeader(env);
  assert.equal(/[\r\n]/.test(issued + expired), false);
  assert.equal(issued.includes("; Secure"), production);
  assert.equal(expired.includes("; Secure"), production);
  assert.equal(issued.replace(value, "").replace("Max-Age=604800", "Max-Age=0"), expired);
  assert.throws(() => buildSessionCookieHeader(value + "\r\nX: yes", env));
});

property("scroll work and timeout fit the remaining budget and reserve", fc.double({ noNaN: true, noDefaultInfinity: true, min: -1e8, max: 1e8 }), (remaining) => {
  const result = resolveStateScrollBudget(remaining);
  const available = Math.max(0, Math.floor(remaining));
  assert.equal(result.remainingMs, available);
  assert.ok(result.timeoutMs <= available && result.maxDurationMs <= 2500);
  if (result.skipped) assert.equal(result.maxDurationMs + result.timeoutMs, 0);
  else {
    assert.ok(result.maxDurationMs >= 100);
    assert.ok(result.maxDurationMs + 500 <= result.timeoutMs);
  }
});
for (const value of [NaN, Infinity, -Infinity, Symbol("invalid"), { valueOf() { throw new Error("coercion"); } }]) {
  assert.equal(resolveStateScrollBudget(value).skipped, true);
}
// Exhaustive bounded model check: monotonicity over all integer budgets in [0, 100000].
let previous = resolveStateScrollBudget(0);
for (let remaining = 1; remaining <= 100000; remaining++) {
  const current = resolveStateScrollBudget(remaining);
  assert.ok(current.maxDurationMs >= previous.maxDurationMs);
  assert.ok(current.timeoutMs >= previous.timeoutMs);
  previous = current;
}
results.push({ name: "scroll monotonicity", method: "exhaustive bounded model check", domain: "integer milliseconds 0..100000", cases: 100001, passed: true });

property("CSS sanitizer is idempotent and rejects appended declaration breakout", fc.string(), (value) => {
  const safe = safeCssValue(value);
  if (safe !== null) {
    assert.equal(safeCssValue(safe), safe);
    assert.equal(safeCssValue(safe + ";color:red"), null);
    assert.equal(safeCssValue(safe + "}"), null);
    assert.equal(safeCssValue(safe + "/*"), null);
  }
});

const segment = fc.stringMatching(/^[a-z][a-z0-9_-]{0,16}$/);
property("credential/session names are excluded at every replica depth", fc.tuple(fc.array(segment, { maxLength: 10 }), fc.constantFrom("cookies.json", ".env", "private", "session.json", "credentials.txt"), fc.array(segment, { maxLength: 10 })), ([before, sensitive, after]) => {
  const segments = [...before, sensitive, ...after];
  assert.equal(isSensitiveReplicaPath(segments.join("/")), true);
  assert.equal(isSensitiveReplicaPath(segments.join("\\")), true);
  assert.equal(isSensitiveReplicaPath(segments.join("/").toUpperCase()), true);
});

property("encrypted credentials round-trip, stay out of envelope keys, and bind context/scope", fc.record({ username: fc.string(), password: fc.string({ minLength: 1 }), cookies: fc.string(), storage: fc.jsonValue() }), (credentials) => {
  const payload = { task: "test-task", ...credentials };
  const before = structuredClone(payload);
  const sealed = sealCredentialPayload(payload, { key, context: "job-a" });
  assert.deepEqual(payload, before);
  for (const field of CREDENTIAL_FIELDS) assert.equal(Object.hasOwn(sealed, field), false);
  assert.deepEqual(openCredentialPayloadWithMetadata(sealed, { key, context: "job-a", previousKeys: "" }).payload, JSON.parse(JSON.stringify(payload)));
  assert.equal(openCredentialPayloadWithMetadata(sealed, { key: nextKey, previousKeys: key, context: "job-a" }).keyIndex, 1);
  assert.throws(() => openCredentialPayloadWithMetadata(sealed, { key, previousKeys: "", context: "job-b" }));
  assert.throws(() => openCredentialPayloadWithMetadata(sealed, { key, previousKeys: "", context: "job-a", scope: "other" }));
  const changed = structuredClone(sealed);
  const ciphertext = Buffer.from(changed.credentialEnvelope.ciphertext, "base64");
  ciphertext[0] ^= 1;
  changed.credentialEnvelope.ciphertext = ciphertext.toString("base64");
  assert.throws(() => openCredentialPayloadWithMetadata(changed, { key, previousKeys: "", context: "job-a" }));
});

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-properties-"));
try {
  const root = path.join(temporary, "root");
  const outside = path.join(temporary, "outside");
  fs.mkdirSync(root); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(root, "valid.json"), "{}");
  fs.writeFileSync(path.join(outside, "secret.json"), "{}");
  fs.symlinkSync(outside, path.join(root, "escape"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => resolveArtifactInputPath(root, path.join(root, "escape", "secret.json")));
  assert.equal(resolveArtifactInputPath(root, path.join(root, "valid.json")), fs.realpathSync(path.join(root, "valid.json")));
  property("path containment rejects traversal outside the root", fc.array(segment, { maxLength: 15 }), (segments) => {
    assert.throws(() => resolveContainedPath(root, path.join(root, "..", "outside", ...segments)));
    if (segments.length) {
      const target = resolveContainedPath(root, path.join(root, ...segments));
      assert.equal(path.isAbsolute(path.relative(root, target)), false);
      assert.equal(path.relative(root, target).split(path.sep).includes(".."), false);
    }
  });
} finally { fs.rmSync(temporary, { recursive: true, force: true }); }

if (process.env.PROPERTY_REPORT) {
  fs.mkdirSync(path.dirname(process.env.PROPERTY_REPORT), { recursive: true });
  fs.writeFileSync(process.env.PROPERTY_REPORT, JSON.stringify({ seed, numRuns, results }, null, 2) + "\n");
}
console.log(JSON.stringify({ passed: true, seed, numRuns, properties: results.length, results }));
