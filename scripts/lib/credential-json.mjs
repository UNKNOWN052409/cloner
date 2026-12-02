import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertLegacyPlaintextCredentialImportEnabled,
  readCredentialJsonWithLegacyOptIn,
  writeCredentialJson,
} from "../../src/security/credential-file.js";
import { isValidCredentialEncryptionKey } from "../../src/security/credential-envelope.js";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const KEY_NAME = "CLONER_CREDENTIAL_ENCRYPTION_KEY";

function readProjectKey(env, envFile) {
  const environmentKey = env[KEY_NAME];
  if (typeof environmentKey === "string" && environmentKey.trim()) {
    return environmentKey.trim();
  }

  try {
    const lines = fs.readFileSync(envFile, "utf8").split(/\r?\n/);
    for (const line of lines.reverse()) {
      const match = line.match(/^\s*(?:export\s+)?CLONER_CREDENTIAL_ENCRYPTION_KEY\s*=\s*(.*?)\s*$/);
      if (!match) continue;
      let value = match[1].trim();
      if (
        value.length >= 2 &&
        ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'")))
      ) {
        value = value.slice(1, -1);
      }
      if (value) return value;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error("credential encryption key configuration could not be read");
  }
  return null;
}

function resolveKey({ key, env = process.env, envFile = path.join(PROJECT_ROOT, ".env"), required }) {
  const candidate = key ?? readProjectKey(env, envFile);
  if (!candidate) {
    if (required) {
      throw new Error(`${KEY_NAME} is required to write protected session files`);
    }
    return undefined;
  }
  if (!isValidCredentialEncryptionKey(candidate)) {
    throw new Error(`${KEY_NAME} must encode exactly 32 bytes as base64 or 64-character hex`);
  }
  if (env === process.env) process.env[KEY_NAME] = candidate;
  return candidate;
}

export function assertCredentialEncryptionConfigured(options = {}) {
  resolveKey({ ...options, required: true });
  return true;
}

/**
 * Read a protected session file. Plaintext compatibility requires the
 * development-only CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT=1 opt-in; new
 * writes always use an envelope.
 */
export function readCredentialJsonFile(file, {
  purpose,
  allowPlaintext = false,
  key,
  env,
  envFile,
} = {}) {
  const resolvedKey = resolveKey({ key, env, envFile, required: false });
  return readCredentialJsonWithLegacyOptIn(file, {
    purpose,
    allowPlaintext,
    ...(env ? { env } : {}),
    ...(resolvedKey ? { key: resolvedKey } : {}),
  });
}

export function writeCredentialJsonFile(file, value, {
  purpose,
  key,
  env,
  envFile,
} = {}) {
  const resolvedKey = resolveKey({ key, env, envFile, required: true });
  return writeCredentialJson(file, value, { purpose, key: resolvedKey });
}

export function preferredCredentialFile(protectedFile, legacyFile, { env = process.env } = {}) {
  if (fs.existsSync(protectedFile)) return protectedFile;
  if (fs.existsSync(legacyFile)) {
    assertLegacyPlaintextCredentialImportEnabled(env);
    return legacyFile;
  }
  return protectedFile;
}
