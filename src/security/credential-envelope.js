import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const CREDENTIAL_FIELDS = Object.freeze(["username", "password", "cookies", "storage"]);
export const CREDENTIAL_ENVELOPE_FIELD = "credentialEnvelope";
const ALGORITHM = "aes-256-gcm";
const VERSION = 1;
const AAD_PREFIX = "cloner:queue-credential:v1:";
const MAX_PREVIOUS_KEYS = 4;

function decodeBase64(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) return null;
  const decoded = Buffer.from(value, "base64");
  return decoded.toString("base64") === value ? decoded : null;
}

function parseKey(value) {
  if (typeof value !== "string") throw new Error("credential encryption key is unavailable or invalid");
  let key = null;
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    key = Buffer.from(value, "hex");
  } else {
    key = decodeBase64(value);
  }
  if (!key || key.length !== 32) throw new Error("credential encryption key is unavailable or invalid");
  return key;
}

function parsePreviousKeys(value = process.env.CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS, activeKey = null) {
  if (value === undefined || value === null || value === "") return [];
  if (typeof value !== "string") throw new Error("previous credential encryption keys are invalid");
  const encodedKeys = value.split(",");
  if (encodedKeys.length > MAX_PREVIOUS_KEYS || encodedKeys.some((entry) => !entry.trim())) {
    throw new Error("previous credential encryption keys are invalid");
  }
  const keys = encodedKeys.map((entry) => parseKey(entry.trim()));
  for (let i = 0; i < keys.length; i++) {
    if (keys.slice(0, i).some((previous) => previous.equals(keys[i]))) {
      throw new Error("previous credential encryption keys are invalid");
    }
  }
  if (activeKey && keys.some((previous) => previous.equals(activeKey))) {
    throw new Error("previous credential encryption keys are invalid");
  }
  return keys;
}

export function isValidCredentialEncryptionKey(value) {
  try {
    parseKey(value);
    return true;
  } catch {
    return false;
  }
}

export function isValidCredentialEncryptionKeyList(value, activeKey = null) {
  try {
    parsePreviousKeys(value, activeKey ? parseKey(activeKey) : null);
    return true;
  } catch {
    return false;
  }
}

function hasMaterial(payload) {
  return CREDENTIAL_FIELDS.some((field) => {
    const value = payload[field];
    return value !== undefined && value !== null && value !== "";
  });
}

function aadFor(context, scope = "queue-credential") {
  if (typeof context !== "string" || context.length === 0) {
    throw new Error("credential envelope context is required");
  }
  if (typeof scope !== "string" || !/^[a-z][a-z0-9-]{0,40}$/.test(scope)) {
    throw new Error("credential envelope scope is invalid");
  }
  const prefix = scope === "queue-credential"
    ? AAD_PREFIX
    : `cloner:${scope}:v1:`;
  return Buffer.from(prefix + context, "utf8");
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function decodeEnvelopePart(value, expectedLength = null) {
  const decoded = decodeBase64(value);
  if (!decoded || (expectedLength !== null && decoded.length !== expectedLength)) {
    throw new Error("credential envelope is malformed");
  }
  return decoded;
}

/**
 * Protect credential-bearing fields before a queue payload is persisted.
 * Payloads without credential material pass through unchanged.
 */
export function sealCredentialPayload(payload, {
  key = process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY,
  context,
  scope = "queue-credential",
} = {}) {
  if (!isRecord(payload)) throw new Error("credential payload must be an object");
  if (Object.hasOwn(payload, CREDENTIAL_ENVELOPE_FIELD)) {
    throw new Error("credential envelope field is reserved");
  }
  if (!hasMaterial(payload)) return payload;

  const encryptionKey = parseKey(key);
  const aad = aadFor(context, scope);
  const credentials = {};
  const safePayload = { ...payload };
  for (const field of CREDENTIAL_FIELDS) {
    if (!Object.hasOwn(safePayload, field)) continue;
    credentials[field] = safePayload[field];
    delete safePayload[field];
  }

  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, encryptionKey, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(credentials), "utf8"),
    cipher.final(),
  ]);

  safePayload[CREDENTIAL_ENVELOPE_FIELD] = {
    version: VERSION,
    algorithm: ALGORITHM,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
  return safePayload;
}

/**
 * Authenticate and restore credential fields in a worker process.
 * Legacy plaintext credential jobs are rejected to prevent silent exposure.
 */
export function openCredentialPayloadWithMetadata(payload, {
  key = process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY,
  previousKeys = process.env.CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS,
  context,
  scope = "queue-credential",
} = {}) {
  if (!isRecord(payload)) throw new Error("credential payload must be an object");
  const hasEnvelope = Object.hasOwn(payload, CREDENTIAL_ENVELOPE_FIELD);
  if (!hasEnvelope) {
    if (hasMaterial(payload)) throw new Error("legacy plaintext credential job rejected");
    return { payload, keyIndex: null };
  }

  if (CREDENTIAL_FIELDS.some((field) => Object.hasOwn(payload, field))) {
    throw new Error("credential envelope contains mixed plaintext fields");
  }

  const envelope = payload[CREDENTIAL_ENVELOPE_FIELD];
  if (
    !isRecord(envelope) ||
    envelope.version !== VERSION ||
    envelope.algorithm !== ALGORITHM ||
    Object.keys(envelope).some((field) => !["version", "algorithm", "iv", "tag", "ciphertext"].includes(field))
  ) {
    throw new Error("credential envelope is malformed");
  }

  const activeKey = parseKey(key);
  const encryptionKeys = [activeKey, ...parsePreviousKeys(previousKeys, activeKey)];
  const iv = decodeEnvelopePart(envelope.iv, 12);
  const tag = decodeEnvelopePart(envelope.tag, 16);
  const ciphertext = decodeEnvelopePart(envelope.ciphertext);
  const aad = aadFor(context, scope);
  let plaintext = null;
  let keyIndex = -1;
  for (let index = 0; index < encryptionKeys.length; index++) {
    try {
      const decipher = createDecipheriv(ALGORITHM, encryptionKeys[index], iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
      keyIndex = index;
      break;
    } catch {
      // Try the next explicitly configured previous key. Never expose which
      // candidate failed; authentication failure remains a single outcome.
    }
  }
  if (keyIndex < 0) throw new Error("credential envelope authentication failed");

  let credentials;
  try {
    credentials = JSON.parse(plaintext);
  } catch {
    throw new Error("credential envelope contents are invalid");
  }
  if (
    !isRecord(credentials) ||
    Object.keys(credentials).some((field) => !CREDENTIAL_FIELDS.includes(field))
  ) {
    throw new Error("credential envelope contents are invalid");
  }

  const restored = { ...payload };
  delete restored[CREDENTIAL_ENVELOPE_FIELD];
  return { payload: { ...restored, ...credentials }, keyIndex };
}

/**
 * Authenticate and restore credential fields in a worker process.
 * Legacy plaintext credential jobs are rejected to prevent silent exposure.
 */
export function openCredentialPayload(payload, options = {}) {
  return openCredentialPayloadWithMetadata(payload, options).payload;
}
