import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { CREDENTIAL_ENVELOPE_FIELD, openCredentialPayload, sealCredentialPayload } from "./credential-envelope.js";

const FILE_SCOPE = "credential-file";
const PURPOSES = new Set(["storage-state", "session-storage", "task-cookies", "task-storage"]);
export const LEGACY_PLAINTEXT_CREDENTIAL_IMPORT_ENV = "CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT";
let cachedWindowsUserSid = null;

function fileContext(purpose) {
  if (!PURPOSES.has(purpose)) throw new Error("credential file purpose is invalid");
  return `cloner-private-json:v1:${purpose}`;
}

function windowsUserSid() {
  if (cachedWindowsUserSid) return cachedWindowsUserSid;
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const output = execFileSync(
    path.join(systemRoot, "System32", "whoami.exe"),
    ["/user", "/fo", "csv", "/nh"],
    { encoding: "utf8", windowsHide: true, timeout: 5000 },
  );
  const sid = output.match(/\bS-1-\d+(?:-\d+)+\b/)?.[0];
  if (!sid) throw new Error("current Windows service identity could not be resolved");
  cachedWindowsUserSid = sid;
  return sid;
}

function secureWindowsDirectory(directory) {
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  try {
    execFileSync(
      path.join(systemRoot, "System32", "icacls.exe"),
      [
        directory,
        "/inheritance:r",
        "/grant:r",
        `*${windowsUserSid()}:(OI)(CI)F`,
        "*S-1-5-18:(OI)(CI)F", // Local System
        "*S-1-5-32-544:(OI)(CI)F", // Built-in Administrators
      ],
      { stdio: "ignore", windowsHide: true, timeout: 5000 },
    );
  } catch {
    throw new Error("Windows credential directory ACL could not be secured");
  }
}

function secureDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") secureWindowsDirectory(directory);
  else fs.chmodSync(directory, 0o700);
}

/**
 * Persist a JSON value in an authenticated encrypted envelope. On POSIX, the
 * destination directory and file are owner-only. On Windows, the directory
 * grants access only to the current process identity, Local System, and
 * Built-in Administrators; credential files inherit that ACL.
 */
export function writeCredentialJson(file, value, { purpose, key } = {}) {
  const context = fileContext(purpose);
  const sealed = sealCredentialPayload(
    { storage: value },
    { ...(key === undefined ? {} : { key }), context, scope: FILE_SCOPE }
  );
  const destination = path.resolve(file);
  const directory = path.dirname(destination);
  secureDirectory(directory);

  const temporary = `${destination}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(sealed), { encoding: "utf8", flag: "wx", mode: 0o600 });
    if (process.platform !== "win32") fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, destination);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
  return destination;
}

export function isLegacyPlaintextCredentialImportEnabled(env = process.env) {
  return [undefined, "", "development", "test"].includes(env?.NODE_ENV) &&
    env?.[LEGACY_PLAINTEXT_CREDENTIAL_IMPORT_ENV] === "1";
}

export function assertLegacyPlaintextCredentialImportEnabled(env = process.env) {
  if (!isLegacyPlaintextCredentialImportEnabled(env)) {
    throw new Error(
      `legacy plaintext credential import is disabled; set ${LEGACY_PLAINTEXT_CREDENTIAL_IMPORT_ENV}=1 outside production to enable it`
    );
  }
}

/**
 * Read a credential file through the development-only legacy-import gate.
 * Low-level callers with a separate trust decision should use
 * readCredentialJson() directly.
 */
export function readCredentialJsonWithLegacyOptIn(file, {
  allowPlaintext = false,
  env = process.env,
  ...options
} = {}) {
  return readCredentialJsonInternal(
    file,
    { ...options, allowPlaintext },
    allowPlaintext ? () => assertLegacyPlaintextCredentialImportEnabled(env) : null,
  );
}

/**
 * Read a protected JSON value. Plaintext is rejected by default. Callers may
 * opt in only through a scoped legacy-import path, then persist their own
 * protected copy before using or retaining the data.
 */
export function readCredentialJson(file, options = {}) {
  return readCredentialJsonInternal(file, options);
}

function readCredentialJsonInternal(file, {
  purpose,
  allowPlaintext = false,
  key,
  previousKeys,
} = {}, beforeLegacyPlaintext = null) {
  const context = fileContext(purpose);
  const text = fs.readFileSync(file, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    if (allowPlaintext) {
      beforeLegacyPlaintext?.();
      return text;
    }
    throw new Error("plaintext credential file rejected");
  }

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.hasOwn(parsed, CREDENTIAL_ENVELOPE_FIELD)) {
    if (Object.keys(parsed).length !== 1) throw new Error("credential file envelope is malformed");
    const opened = openCredentialPayload(
      parsed,
      {
        ...(key === undefined ? {} : { key }),
        ...(previousKeys === undefined ? {} : { previousKeys }),
        context,
        scope: FILE_SCOPE,
      }
    );
    if (
      !opened ||
      typeof opened !== "object" ||
      Array.isArray(opened) ||
      Object.keys(opened).length !== 1 ||
      !Object.hasOwn(opened, "storage")
    ) {
      throw new Error("credential file contents are invalid");
    }
    return opened.storage;
  }

  if (!allowPlaintext) throw new Error("plaintext credential file rejected");
  beforeLegacyPlaintext?.();
  return parsed;
}
