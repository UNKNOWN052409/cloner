#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readCredentialJson,
  readCredentialJsonWithLegacyOptIn,
  writeCredentialJson,
} from "../src/security/credential-file.js";
import { resolveArtifactInputPath, resolveContainedPath } from "../src/security/artifact-input.js";
import { parseCookies } from "../src/browser.js";

const previousKey = process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY;
const previousKeys = process.env.CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS;
const previousNodeEnv = process.env.NODE_ENV;
const previousPlaintextImport = process.env.CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT;
const previousPurgeOnDone = process.env.PURGE_CREDS_ON_DONE;
const testKey = Buffer.alloc(32, 0x5a).toString("base64");
const alternateKey = Buffer.alloc(32, 0x6b).toString("base64");
const sentinel = "synthetic-credential-file-canary";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "credential-files-test-"));
const results = [];
let credentialRoot;
let stateFile;
let artifactRoot;
let inRootFile;
let outsideFile;

async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("  [PASS]", name);
  } catch (error) {
    results.push({ name, ok: false });
    console.error("  [FAIL]", name, "--", error?.message || String(error));
  }
}

try {
  process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY = testKey;
  delete process.env.CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS;
  credentialRoot = path.join(tmp, "inherited-acl-root");
  fs.mkdirSync(credentialRoot, { recursive: true });
  if (process.platform === "win32") {
    const icacls = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe");
    execFileSync(icacls, [credentialRoot, "/grant", "*S-1-1-0:(OI)(CI)RX"], {
      stdio: "ignore",
      windowsHide: true,
    });
  }
  stateFile = path.join(credentialRoot, "auth", "session.json");
  artifactRoot = path.join(tmp, "artifact-root");
  inRootFile = path.join(artifactRoot, "auth", "session.json");
  outsideFile = path.join(tmp, "outside-session.json");
  fs.mkdirSync(path.dirname(inRootFile), { recursive: true });
  fs.writeFileSync(inRootFile, "{}");
  fs.writeFileSync(outsideFile, "{}");
  const state = {
    cookies: [{ name: "sid", value: sentinel, domain: "example.test" }],
    origins: [{ origin: "https://example.test", localStorage: [{ name: "token", value: sentinel }] }],
  };

  await check("credential JSON round-trips through AES-GCM", () => {
    writeCredentialJson(stateFile, state, { purpose: "storage-state" });
    assert.deepEqual(readCredentialJson(stateFile, { purpose: "storage-state" }), state);
  });
  await check("persisted file contains no synthetic secret material", () => {
    const raw = fs.readFileSync(stateFile, "utf8");
    assert.match(raw, /"credentialEnvelope"/);
    assert.doesNotMatch(raw, new RegExp(sentinel));
    assert.doesNotMatch(raw, /"cookies"\s*:/);
    assert.doesNotMatch(raw, /"origins"\s*:/);
  });
  await check("file purpose is authenticated", () => {
    assert.throws(
      () => readCredentialJson(stateFile, { purpose: "session-storage" }),
      /authentication failed/
    );
  });
  await check("wrong encryption key is rejected", () => {
    assert.throws(
      () => readCredentialJson(stateFile, { purpose: "storage-state", key: alternateKey }),
      /authentication failed/
    );
  });
  await check("previous-key imported files decrypt without mutating their source", () => {
    const rotatedFile = path.join(tmp, "private", "rotated.json");
    writeCredentialJson(rotatedFile, state, { purpose: "task-storage", key: alternateKey });
    const oldCiphertext = fs.readFileSync(rotatedFile, "utf8");
    process.env.CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS = alternateKey;
    assert.deepEqual(readCredentialJson(rotatedFile, { purpose: "task-storage" }), state);
    assert.equal(fs.readFileSync(rotatedFile, "utf8"), oldCiphertext, "imported source files must remain byte-identical");
  });
  await check("tampered ciphertext is rejected", () => {
    const envelope = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const ciphertext = envelope.credentialEnvelope.ciphertext;
    envelope.credentialEnvelope.ciphertext = (ciphertext[0] === "A" ? "B" : "A") + ciphertext.slice(1);
    fs.writeFileSync(stateFile, JSON.stringify(envelope));
    assert.throws(
      () => readCredentialJson(stateFile, { purpose: "storage-state" }),
      /authentication failed/
    );
    writeCredentialJson(stateFile, state, { purpose: "storage-state" });
  });
  await check("plaintext is rejected unless legacy import is explicit", () => {
    const legacy = path.join(tmp, "legacy.json");
    fs.writeFileSync(legacy, JSON.stringify(state));
    assert.throws(() => readCredentialJson(legacy, { purpose: "storage-state" }), /plaintext credential file rejected/);
    assert.deepEqual(readCredentialJson(legacy, { purpose: "storage-state", allowPlaintext: true }), state);
    assert.throws(
      () => readCredentialJsonWithLegacyOptIn(legacy, {
        purpose: "storage-state",
        allowPlaintext: true,
        env: { NODE_ENV: "production", CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT: "1" },
      }),
      /legacy plaintext credential import is disabled/,
    );
    assert.deepEqual(readCredentialJsonWithLegacyOptIn(legacy, {
      purpose: "storage-state",
      allowPlaintext: true,
      env: { NODE_ENV: "test", CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT: "1" },
    }), state);
  });
  await check("legacy opt-in does not block an encrypted production read", () => {
    assert.deepEqual(readCredentialJsonWithLegacyOptIn(stateFile, {
      purpose: "storage-state",
      allowPlaintext: true,
      env: { NODE_ENV: "production" },
    }), state);
  });
  await check("missing key fails closed before creating a file", () => {
    const missingKeyFile = path.join(tmp, "missing-key.json");
    delete process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY;
    assert.throws(
      () => writeCredentialJson(missingKeyFile, state, { purpose: "storage-state" }),
      /key is unavailable or invalid/
    );
    assert.equal(fs.existsSync(missingKeyFile), false);
    process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY = testKey;
  });
  await check("unapproved purpose is rejected", () => {
    assert.throws(() => writeCredentialJson(path.join(tmp, "invalid.json"), state, { purpose: "manifest" }), /purpose is invalid/);
  });
  await check("artifact session input resolves only below its configured root", () => {
    assert.equal(resolveContainedPath(artifactRoot, inRootFile), path.resolve(inRootFile));
    assert.throws(() => resolveContainedPath(artifactRoot, outsideFile), /outside the configured root/);
    assert.equal(resolveArtifactInputPath(artifactRoot, inRootFile), fs.realpathSync(inRootFile));
    assert.throws(() => resolveArtifactInputPath(artifactRoot, outsideFile), /outside the artifacts root/);
    assert.throws(() => resolveArtifactInputPath(artifactRoot, artifactRoot), /outside the artifacts root/);
  });
  if (process.platform !== "win32") {
    await check("artifact session input rejects symlinks that escape the root", () => {
      const link = path.join(artifactRoot, "auth", "external-session.json");
      fs.symlinkSync(outsideFile, link);
      assert.throws(() => resolveArtifactInputPath(artifactRoot, link), /outside the artifacts root/);
    });
  }
  if (process.platform !== "win32") {
    await check("POSIX credential files and directories are owner-only", () => {
      assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(stateFile)).mode & 0o777, 0o700);
    });
  } else {
    await check("Windows credential directory and file ACLs exclude inherited principals", () => {
      const systemRoot = process.env.SystemRoot || "C:\\Windows";
      const whoami = path.join(systemRoot, "System32", "whoami.exe");
      const icacls = path.join(systemRoot, "System32", "icacls.exe");
      const userSid = execFileSync(whoami, ["/user", "/fo", "csv", "/nh"], {
        encoding: "utf8",
        windowsHide: true,
      }).match(/\bS-1-\d+(?:-\d+)+\b/)?.[0];
      assert.ok(userSid, "current Windows SID must be available");

      const readAclEntries = (target) => {
        const snapshot = path.join(tmp, `acl-${path.basename(target)}.txt`);
        execFileSync(icacls, [target, "/save", snapshot], {
          stdio: "ignore",
          windowsHide: true,
        });
        const serializedAcl = fs.readFileSync(snapshot, "utf16le");
        fs.unlinkSync(snapshot);
        const entries = [...serializedAcl.matchAll(/\(([AD]);([^;]*);([^;]*);;;(S-1-[0-9-]+|[A-Z]{2})\)/g)]
          .map((match) => ({ type: match[1], flags: match[2], rights: match[3], sid: match[4] }));
        if (!entries.length) throw new Error(`could not parse saved ACL: ${serializedAcl.trim()}`);
        return entries;
      };
      const expectedPrincipals = [
        new Set([userSid]),
        new Set(["S-1-5-18", "SY"]),
        new Set(["S-1-5-32-544", "BA"]),
      ];
      const parentPrincipals = new Set(readAclEntries(credentialRoot).map((entry) => entry.sid));
      assert.ok(
        parentPrincipals.has("S-1-1-0") || parentPrincipals.has("WD"),
        "test parent must have a broad Everyone ACE",
      );
      for (const target of [path.dirname(stateFile), stateFile]) {
        const entries = readAclEntries(target);
        assert.equal(
          entries.length,
          3,
          `unexpected ACL entry count on ${path.basename(target)}: ${entries.map((entry) => entry.sid).join(",")}`,
        );
        for (const principalGroup of expectedPrincipals) {
          assert.ok(
            entries.some((entry) => principalGroup.has(entry.sid)),
            `required Windows principal missing on ${path.basename(target)}`,
          );
        }
        assert.ok(entries.every((entry) => entry.type === "A" && entry.rights === "FA"));
      }
    });
  }

  await check("platform task credentials are encrypted and transparently restored", async () => {
    // The task module captures its data root at import time. Import it only
    // after moving into this test-owned temporary directory.
    const originalCwd = process.cwd();
    process.chdir(tmp);
    try {
      const tasks = await import("../src/platform/tasks.js?credential-file-test");
      const cookies = [{ name: "sid", value: sentinel, domain: ".example.test" }];
      const storage = { origin: "https://example.test", localStorage: [{ name: "token", value: sentinel }] };
      const cookieText = JSON.stringify(cookies);
      const task = tasks.createTask({ url: "https://example.test/", cookies: cookieText, storage });
      const cookiesFile = path.join(tasks.taskDir(task.id), "private", "cookies.json");
      const storageFile = path.join(tasks.taskDir(task.id), "private", "storage.json");
      assert.doesNotMatch(fs.readFileSync(cookiesFile, "utf8"), new RegExp(sentinel));
      assert.doesNotMatch(fs.readFileSync(storageFile, "utf8"), new RegExp(sentinel));
      process.env.NODE_ENV = "production";
      delete process.env.CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT;
      const credentials = tasks.loadPrivateCredentials(task.id);
      assert.equal(typeof credentials.cookies, "string");
      assert.deepEqual(parseCookies(credentials.cookies), cookies.map((cookie) => ({ ...cookie, httpOnly: false, secure: false, path: "/", expires: undefined, sameSite: undefined })));
      assert.deepEqual(credentials.storage, storage);
      process.env.PURGE_CREDS_ON_DONE = "1";
      const terminalTask = tasks.updateTask(task.id, { status: "done" }, "test finished");
      assert.equal(terminalTask.credentialsPurged, true);
      assert.equal(fs.existsSync(cookiesFile), false, "terminal tasks purge stored cookie credentials");
      assert.equal(fs.existsSync(storageFile), false, "terminal tasks purge stored storage credentials");
      tasks.deleteTask(task.id);

      const failedTask = tasks.createTask({ url: "https://example.test/failure", cookies: cookieText });
      const failedCookiesFile = path.join(tasks.taskDir(failedTask.id), "private", "cookies.json");
      const failedMeta = tasks.updateTask(failedTask.id, { status: "error", error: "synthetic failure" });
      assert.equal(failedMeta.credentialsPurged, true);
      assert.equal(fs.existsSync(failedCookiesFile), false, "failed tasks purge stored cookie credentials");
      tasks.deleteTask(failedTask.id);

      const legacyTask = tasks.createTask({ url: "https://example.test/legacy" });
      const legacyDir = path.join(tasks.taskDir(legacyTask.id), "private");
      fs.mkdirSync(legacyDir, { recursive: true });
      const legacyCookiesFile = path.join(legacyDir, "cookies.json");
      const legacyStorageFile = path.join(legacyDir, "storage.json");
      const legacyCookiesText = cookieText;
      const legacyStorageText = JSON.stringify(storage);
      fs.writeFileSync(legacyCookiesFile, legacyCookiesText);
      fs.writeFileSync(legacyStorageFile, legacyStorageText);
      process.env.NODE_ENV = "production";
      delete process.env.CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT;
      assert.throws(
        () => tasks.loadPrivateCredentials(legacyTask.id),
        /legacy plaintext credential import is disabled/,
      );
      assert.equal(fs.readFileSync(legacyCookiesFile, "utf8"), legacyCookiesText, "production rejection must leave legacy cookie data unchanged");
      assert.equal(fs.readFileSync(legacyStorageFile, "utf8"), legacyStorageText, "production rejection must leave legacy storage data unchanged");
      process.env.NODE_ENV = "test";
      process.env.CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT = "1";
      const migrated = tasks.loadPrivateCredentials(legacyTask.id);
      assert.deepEqual(parseCookies(migrated.cookies), credentials.cookies ? parseCookies(credentials.cookies) : []);
      assert.deepEqual(migrated.storage, storage);
      assert.doesNotMatch(fs.readFileSync(legacyCookiesFile, "utf8"), new RegExp(sentinel));
      assert.doesNotMatch(fs.readFileSync(legacyStorageFile, "utf8"), new RegExp(sentinel));
      tasks.deleteTask(legacyTask.id);

      const rotatedTask = tasks.createTask({ url: "https://example.test/rotated" });
      const rotatedStorageFile = path.join(tasks.taskDir(rotatedTask.id), "private", "storage.json");
      writeCredentialJson(rotatedStorageFile, storage, { purpose: "task-storage", key: alternateKey });
      process.env.CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS = alternateKey;
      assert.deepEqual(tasks.loadPrivateCredentials(rotatedTask.id).storage, storage);
      delete process.env.CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS;
      assert.deepEqual(readCredentialJson(rotatedStorageFile, {
        purpose: "task-storage",
        key: testKey,
        previousKeys: "",
      }), storage, "platform-owned task file is rewrapped under the active key");
      tasks.deleteTask(rotatedTask.id);

      const configuredKey = process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY;
      delete process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY;
      try {
        assert.throws(
          () => tasks.createTask({ url: "https://example.test/no-key", cookies }),
          /key is unavailable or invalid/
        );
      } finally {
        process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY = configuredKey;
      }
    } finally {
      process.chdir(originalCwd);
    }
  });
} finally {
  if (previousKey === undefined) delete process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY;
  else process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY = previousKey;
  if (previousKeys === undefined) delete process.env.CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS;
  else process.env.CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS = previousKeys;
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  if (previousPlaintextImport === undefined) delete process.env.CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT;
  else process.env.CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT = previousPlaintextImport;
  if (previousPurgeOnDone === undefined) delete process.env.PURGE_CREDS_ON_DONE;
  else process.env.PURGE_CREDS_ON_DONE = previousPurgeOnDone;
  fs.rmSync(tmp, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.ok);
console.log(`\n=== credential-file tests: ${results.length - failed.length} PASS / ${failed.length} FAIL ===`);
if (failed.length) process.exit(1);
