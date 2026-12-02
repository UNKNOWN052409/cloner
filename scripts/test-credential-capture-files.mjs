#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  preferredCredentialFile,
  readCredentialJsonFile,
  writeCredentialJsonFile,
} from "./lib/credential-json.mjs";
import { loadCookies } from "../src/browser.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "credential-capture-files-"));
const key = crypto.randomBytes(32).toString("base64");
const originalEnvironmentKey = process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY;
const expected = {
  cookies: [{ name: "synthetic-session", value: "synthetic-auth-canary", domain: "example.test", path: "/" }],
  origins: [{ origin: "https://example.test", localStorage: [{ name: "test", value: "synthetic-storage-canary" }] }],
};

try {
  const projectEnv = path.join(tempRoot, ".env");
  fs.writeFileSync(projectEnv, `CLONER_CREDENTIAL_ENCRYPTION_KEY="${key}"\n`, { mode: 0o600 });

  const protectedFile = path.join(tempRoot, "session.json");
  writeCredentialJsonFile(protectedFile, expected, {
    purpose: "storage-state",
    env: {},
    envFile: projectEnv,
  });
  const protectedText = fs.readFileSync(protectedFile, "utf8");
  assert.doesNotMatch(protectedText, /synthetic-auth-canary|synthetic-storage-canary/);
  assert.deepEqual(readCredentialJsonFile(protectedFile, {
    purpose: "storage-state",
    env: {},
    envFile: projectEnv,
  }), expected);

  const cookieFile = path.join(tempRoot, "cookies.json");
  const expectedCookies = [{
    name: "synthetic-session",
    value: "synthetic-cookie-canary",
    domain: "example.test",
    path: "/",
    expires: -1,
    httpOnly: true,
    secure: true,
  }];
  writeCredentialJsonFile(cookieFile, expectedCookies, {
    purpose: "task-cookies",
    env: {},
    envFile: projectEnv,
  });
  process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY = key;
  assert.doesNotMatch(fs.readFileSync(cookieFile, "utf8"), /synthetic-cookie-canary/);
  assert.deepEqual(loadCookies(cookieFile), expectedCookies.map((cookie) => ({
    ...cookie,
    sameSite: undefined,
  })));

  const explicitLegacyCookieFile = path.join(tempRoot, "explicit-legacy-cookies.json");
  fs.writeFileSync(explicitLegacyCookieFile, JSON.stringify(expectedCookies));
  assert.deepEqual(loadCookies(explicitLegacyCookieFile), expectedCookies.map((cookie) => ({
    ...cookie,
    sameSite: undefined,
  })), "an explicitly supplied CLI cookie file remains importable");

  const legacyFile = path.join(tempRoot, "legacy-session.json");
  fs.writeFileSync(legacyFile, JSON.stringify(expected));
  assert.throws(
    () => readCredentialJsonFile(legacyFile, { purpose: "storage-state", env: {}, envFile: projectEnv }),
    /plaintext credential file rejected/,
  );
  assert.throws(
    () => readCredentialJsonFile(legacyFile, {
      purpose: "storage-state",
      allowPlaintext: true,
      env: {},
      envFile: projectEnv,
    }),
    /CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT=1/,
  );
  assert.deepEqual(readCredentialJsonFile(legacyFile, {
    purpose: "storage-state",
    allowPlaintext: true,
    env: { CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT: "1" },
    envFile: projectEnv,
  }), expected);
  assert.throws(
    () => readCredentialJsonFile(legacyFile, {
      purpose: "storage-state",
      allowPlaintext: true,
      env: { NODE_ENV: "production", CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT: "1" },
      envFile: projectEnv,
    }),
    /outside production/,
  );
  assert.throws(
    () => readCredentialJsonFile(legacyFile, {
      purpose: "storage-state",
      allowPlaintext: true,
      env: { CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT: "true" },
      envFile: projectEnv,
    }),
    /CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT=1/,
  );

  const protectedPath = path.join(tempRoot, "private", "session.json");
  assert.throws(
    () => preferredCredentialFile(protectedPath, legacyFile, { env: {} }),
    /CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT=1/,
  );
  assert.equal(
    preferredCredentialFile(protectedPath, legacyFile, {
      env: { CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT: "1" },
    }),
    legacyFile,
  );
  assert.throws(
    () => preferredCredentialFile(protectedPath, legacyFile, {
      env: { NODE_ENV: "production", CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT: "1" },
    }),
    /outside production/,
  );
  fs.mkdirSync(path.dirname(protectedPath), { recursive: true });
  fs.writeFileSync(protectedPath, "protected fixture placeholder");
  assert.equal(preferredCredentialFile(protectedPath, legacyFile, { env: {} }), protectedPath);

  assert.throws(
    () => writeCredentialJsonFile(path.join(tempRoot, "missing-key.json"), expected, {
      purpose: "storage-state",
      env: {},
      envFile: path.join(tempRoot, "missing.env"),
    }),
    /CLONER_CREDENTIAL_ENCRYPTION_KEY is required/,
  );

  console.log("credential capture files: encrypted round-trip, gated legacy imports, explicit CLI cookie import, and missing-key failure passed");
} finally {
  if (originalEnvironmentKey === undefined) delete process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY;
  else process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY = originalEnvironmentKey;
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
