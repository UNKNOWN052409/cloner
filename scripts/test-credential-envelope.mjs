import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  CREDENTIAL_ENVELOPE_FIELD,
  isValidCredentialEncryptionKey,
  isValidCredentialEncryptionKeyList,
  openCredentialPayload,
  openCredentialPayloadWithMetadata,
  sealCredentialPayload,
} from "../src/security/credential-envelope.js";
import { validateEnv, SECRET_KEYS } from "../src/config-schema.js";
import { createCloneQueue, redactCredentials } from "../src/queues/clone-queue.js";
import { startCloneWorker } from "../src/workers/clone-worker.js";

const key = Buffer.alloc(32, 7).toString("base64");
const otherKey = Buffer.alloc(32, 8).toString("base64");
const thirdKey = Buffer.alloc(32, 9).toString("base64");
const extraKeys = [2, 3, 4, 5].map((byte) => Buffer.alloc(32, byte).toString("base64"));
const context = "credential-envelope-test-job";
const sentinels = {
  username: "user-canary-q17",
  password: "password-canary-r29",
  cookie: "cookie-canary-s31",
  storage: "storage-canary-t43",
};

let checks = 0;
function check(name, fn) {
  fn();
  checks++;
  console.log(`PASS  ${name}`);
}

function expectThrow(name, fn, pattern = /credential|key|envelope|plaintext/i) {
  assert.throws(fn, pattern);
  checks++;
  console.log(`PASS  ${name}`);
}

check("accepts only 32-byte keys encoded as canonical base64 or 64-char hex", () => {
  assert.equal(isValidCredentialEncryptionKey(key), true);
  assert.equal(isValidCredentialEncryptionKey(Buffer.alloc(32, 7).toString("hex")), true);
  assert.equal(isValidCredentialEncryptionKey("short"), false);
  assert.equal(isValidCredentialEncryptionKey("A".repeat(44)), false);
});

check("previous-key list is optional, bounded to four, unique, and strictly encoded", () => {
  assert.equal(isValidCredentialEncryptionKeyList(""), true);
  assert.equal(isValidCredentialEncryptionKeyList(`${otherKey},${thirdKey}`), true);
  assert.equal(isValidCredentialEncryptionKeyList(key, key), false);
  assert.equal(isValidCredentialEncryptionKeyList([otherKey, otherKey].join(",")), false);
  assert.equal(isValidCredentialEncryptionKeyList([otherKey, ...extraKeys].join(",")), false);
  assert.equal(isValidCredentialEncryptionKeyList(`${otherKey},,${thirdKey}`), false);
  assert.equal(isValidCredentialEncryptionKeyList("not-a-key"), false);
});

check("production API and worker require the shared encryption key", () => {
  const common = {
    NODE_ENV: "production",
    PGHOST: "postgres",
    PGPORT: "5432",
    PGDATABASE: "cloner",
    PGUSER: "cloner",
    PGPASSWORD: "unit-database-password",
    PURGE_CREDS_ON_DONE: "1",
    REDIS_URL: "redis://redis:6379",
    CLONER_CREDENTIAL_ENCRYPTION_KEY: key,
    CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS: otherKey,
  };
  assert.equal(validateEnv({ role: "api", env: common, mode: "production" }).ok, true);
  assert.equal(validateEnv({ role: "worker", env: common, mode: "production" }).ok, true);
  for (const role of ["api", "worker"]) {
    const plaintextImportEnabled = validateEnv({
      role,
      env: { ...common, CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT: "1" },
      mode: "production",
    });
    assert.equal(plaintextImportEnabled.ok, false);
    assert.ok(plaintextImportEnabled.errors.some((error) =>
      error.includes("CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT") && error.includes("development-only")
    ));

    const missing = { ...common };
    delete missing.CLONER_CREDENTIAL_ENCRYPTION_KEY;
    const result = validateEnv({ role, env: missing, mode: "production" });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.includes("CLONER_CREDENTIAL_ENCRYPTION_KEY")));
    const malformed = validateEnv({
      role,
      env: { ...common, CLONER_CREDENTIAL_ENCRYPTION_KEY: "bad-key-canary" },
      mode: "production",
    });
    assert.equal(malformed.ok, false);
    assert.ok(malformed.errors.some((error) => error.includes("32 bytes")));
    assert.ok(!malformed.errors.join("\n").includes("bad-key-canary"));
  }
  assert.ok(SECRET_KEYS.includes("CLONER_CREDENTIAL_ENCRYPTION_KEY"));
  assert.ok(SECRET_KEYS.includes("CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS"));
  for (const role of ["api", "worker"]) {
    const invalidPreviousKeys = validateEnv({
      role,
      env: { ...common, CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS: `${otherKey},invalid-key` },
      mode: "production",
    });
    assert.equal(invalidPreviousKeys.ok, false);
    assert.ok(invalidPreviousKeys.errors.some((error) => error.includes("CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS")));
    assert.ok(!invalidPreviousKeys.errors.join("\n").includes(otherKey));
    const duplicateActive = validateEnv({
      role,
      env: { ...common, CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS: key },
      mode: "production",
    });
    assert.equal(duplicateActive.ok, false);
  }
});

const sourcePayload = {
  url: "https://fixture.invalid/account",
  taskId: "task-canary-1",
  username: sentinels.username,
  password: sentinels.password,
  cookies: [{ name: "sid", value: sentinels.cookie }],
  storage: { localStorage: { session: sentinels.storage } },
};
const sealed = sealCredentialPayload(sourcePayload, { key, context });
const oldSealed = sealCredentialPayload(sourcePayload, { key: otherKey, context });

check("seals only credential fields and leaves ordinary job fields readable", () => {
  const serialized = JSON.stringify(sealed);
  for (const secret of Object.values(sentinels)) assert.ok(!serialized.includes(secret));
  assert.equal(sealed.url, sourcePayload.url);
  assert.equal(sealed.taskId, sourcePayload.taskId);
  assert.deepEqual(Object.keys(sealed[CREDENTIAL_ENVELOPE_FIELD]).sort(), [
    "algorithm", "ciphertext", "iv", "tag", "version",
  ]);
  assert.equal(sealed[CREDENTIAL_ENVELOPE_FIELD].algorithm, "aes-256-gcm");
  assert.equal(sealed[CREDENTIAL_ENVELOPE_FIELD].version, 1);
});

check("opens a valid envelope and restores the original credential fields", () => {
  assert.deepEqual(openCredentialPayload(sealed, { key, previousKeys: "", context }), sourcePayload);
  const opened = openCredentialPayloadWithMetadata(sealed, { key, previousKeys: otherKey, context });
  assert.deepEqual(opened.payload, sourcePayload);
  assert.equal(opened.keyIndex, 0);
});

check("active-plus-previous key ring opens pending old-key envelopes and reports the matching slot", () => {
  const opened = openCredentialPayloadWithMetadata(oldSealed, { key, previousKeys: otherKey, context });
  assert.deepEqual(opened.payload, sourcePayload);
  assert.equal(opened.keyIndex, 1);
  assert.deepEqual(openCredentialPayload(oldSealed, { key, previousKeys: otherKey, context }), sourcePayload);
});

check("payloads without credential material pass through without a key", () => {
  const publicPayload = { url: "https://fixture.invalid/public", policy: { maxPages: 2 } };
  assert.equal(sealCredentialPayload(publicPayload, { key: "", context }), publicPayload);
  assert.deepEqual(openCredentialPayload(publicPayload, { key: "", context }), publicPayload);
  assert.deepEqual(openCredentialPayload({ username: null, cookies: "" }, { key: "", context }), {
    username: null,
    cookies: "",
  });
});

expectThrow("credential payload cannot be sealed without a valid key", () =>
  sealCredentialPayload(sourcePayload, { key: "", context }));
expectThrow("wrong key fails authentication", () =>
  openCredentialPayload(sealed, { key: otherKey, previousKeys: "", context }));
expectThrow("old-key ciphertext fails when its previous key is removed", () =>
  openCredentialPayload(oldSealed, { key, previousKeys: "", context }));
expectThrow("job id is authenticated as envelope context", () =>
  openCredentialPayload(sealed, { key, previousKeys: "", context: "different-job" }));
expectThrow("legacy plaintext credential jobs are rejected", () =>
  openCredentialPayload(sourcePayload, { key, previousKeys: "", context }));
expectThrow("envelope cannot be mixed with plaintext credential fields", () =>
  openCredentialPayload({ ...sealed, username: sentinels.username }, { key, previousKeys: "", context }));
expectThrow("caller cannot inject the reserved envelope property", () =>
  sealCredentialPayload({ url: sourcePayload.url, [CREDENTIAL_ENVELOPE_FIELD]: {} }, { key, context }));

check("modified authentication tag and ciphertext are rejected", () => {
  const tamper = (value) => (value[0] === "A" ? "B" : "A") + value.slice(1);
  const alteredTag = structuredClone(sealed);
  alteredTag[CREDENTIAL_ENVELOPE_FIELD].tag = tamper(alteredTag[CREDENTIAL_ENVELOPE_FIELD].tag);
    assert.throws(() => openCredentialPayload(alteredTag, { key, previousKeys: "", context }));
  const alteredCiphertext = structuredClone(sealed);
  alteredCiphertext[CREDENTIAL_ENVELOPE_FIELD].ciphertext = tamper(alteredCiphertext[CREDENTIAL_ENVELOPE_FIELD].ciphertext);
    assert.throws(() => openCredentialPayload(alteredCiphertext, { key, previousKeys: "", context }));
});

check("dead-letter redaction removes both plaintext fields and encrypted envelopes", () => {
  const redacted = redactCredentials({
    ...sealed,
    username: sentinels.username,
    password: sentinels.password,
    cookies: [{ value: sentinels.cookie }],
    storage: { session: sentinels.storage },
  });
  const serialized = JSON.stringify(redacted);
  for (const secret of Object.values(sentinels)) assert.ok(!serialized.includes(secret));
  assert.ok(!Object.hasOwn(redacted, CREDENTIAL_ENVELOPE_FIELD));
  assert.equal(redacted.url, sourcePayload.url);
  assert.equal(redacted.credentialsRedacted, true);
});

async function testQueueWorkerBoundary() {
  const previousKey = process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY;
  const previousPreviousKeys = process.env.CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS;
  process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY = key;
  process.env.CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS = otherKey;

  const events = new EventEmitter();
  const jobs = new Map();
  const queue = {
    addCalls: [],
    async add(name, data, opts = {}) {
      const job = {
        id: opts.jobId,
        name,
        data,
        opts,
        attemptsMade: 0,
        async getState() { return "waiting"; },
      };
      this.addCalls.push({ data, opts });
      jobs.set(job.id, job);
      return job;
    },
    async getJob(id) { return jobs.get(id) || null; },
    async close() {},
  };
  const dlq = { async add() {}, async close() {} };
  const connection = { async quit() {} };
  const q = createCloneQueue({
    redisUrl: "redis://credential-envelope.mock:6379",
    failedJobTtlMs: 0,
    bullmqFactory: async () => ({
      connection,
      eventsConnection: connection,
      queue,
      dlq,
      events,
    }),
  });

  let workerHandle = null;
  let observedPayload = null;
  try {
    assert.equal(await q.ready, "bullmq");
    const entry = q.enqueue({ payload: sourcePayload, jobId: context });
    const queuedJob = jobs.get(context);
    assert.ok(queuedJob, "BullMQ producer must add the job");
    const serialized = JSON.stringify(queuedJob.data);
    for (const secret of Object.values(sentinels)) assert.ok(!serialized.includes(secret));
    assert.ok(queuedJob.data.payload[CREDENTIAL_ENVELOPE_FIELD]);
    assert.equal(entry.status, "queued");
    checks++;
    console.log("PASS  BullMQ producer stores no plaintext credentials");

    let processor;
    const worker = new EventEmitter();
    worker.close = async () => {};
    worker.isRunning = () => true;
    workerHandle = startCloneWorker({
      workerFactory: ({ processor: realProcessor }) => {
        processor = realProcessor;
        return worker;
      },
      registerSignals: false,
      registerHealth: false,
      workerId: "credential-envelope-test-worker",
      executor: async (payload) => {
        observedPayload = payload;
        return { status: "completed", passed: true };
      },
    });

    const returnValue = await processor({
      id: context,
      data: queuedJob.data,
      async updateProgress() {},
    });
    assert.deepEqual(observedPayload, sourcePayload);
    assert.deepEqual(JSON.parse(returnValue), { status: "completed", passed: true });
    events.emit("completed", { jobId: context, returnvalue: returnValue });
    assert.equal(entry.status, "completed");
    checks++;
    console.log("PASS  BullMQ worker decrypts credentials before execution");

    const oldPendingData = structuredClone(queuedJob.data);
    oldPendingData.payload = oldSealed;
    await processor({ id: context, data: oldPendingData, async updateProgress() {} });
    assert.deepEqual(observedPayload, sourcePayload);
    checks++;
    console.log("PASS  worker decrypts an already-persisted job with a configured previous key");

    let rejectedExecutions = 0;
    const corrupted = structuredClone(queuedJob.data);
    corrupted.payload[CREDENTIAL_ENVELOPE_FIELD].tag =
      corrupted.payload[CREDENTIAL_ENVELOPE_FIELD].tag[0] === "A"
        ? "B" + corrupted.payload[CREDENTIAL_ENVELOPE_FIELD].tag.slice(1)
        : "A" + corrupted.payload[CREDENTIAL_ENVELOPE_FIELD].tag.slice(1);
    const rejectingWorker = startCloneWorker({
      workerFactory: ({ processor: realProcessor }) => {
        processor = realProcessor;
        const handle = new EventEmitter();
        handle.close = async () => {};
        return handle;
      },
      registerSignals: false,
      registerHealth: false,
      executor: async () => {
        rejectedExecutions++;
        return { status: "completed" };
      },
    });
    await assert.rejects(
      processor({ id: context, data: corrupted, async updateProgress() {} }),
      (error) => error.name === "UnrecoverableError" && !Object.values(sentinels).some((secret) => error.message.includes(secret)),
    );
    const moved = structuredClone(queuedJob.data);
    moved.jobId = "different-job-id";
    await assert.rejects(
      processor({ id: context, data: moved, async updateProgress() {} }),
      (error) => error.name === "UnrecoverableError" && !Object.values(sentinels).some((secret) => error.message.includes(secret)),
    );
    assert.equal(rejectedExecutions, 0);
    await rejectingWorker.close();
    checks++;
    console.log("PASS  worker rejects corrupted or re-identified envelopes before clone execution");

    const previous = process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY;
    delete process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY;
    const rejectedEntry = q.enqueue({
      payload: { url: sourcePayload.url, username: sentinels.username },
      jobId: "missing-key-job",
    });
    assert.equal(rejectedEntry.status, "error");
    assert.equal(queue.addCalls.length, 1);
    assert.ok(!JSON.stringify(rejectedEntry.history).includes(sentinels.username));
    assert.ok(!JSON.stringify(q.listDeadLetter()).includes(sentinels.username));
    if (previous !== undefined) process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY = previous;
    checks++;
    console.log("PASS  producer fails closed without writing an unencrypted job when key is absent");
  } finally {
    await workerHandle?.close();
    await q.close();
    if (previousKey === undefined) delete process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY;
    else process.env.CLONER_CREDENTIAL_ENCRYPTION_KEY = previousKey;
    if (previousPreviousKeys === undefined) delete process.env.CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS;
    else process.env.CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS = previousPreviousKeys;
  }
}

await testQueueWorkerBoundary();
console.log(`\nRESULT: PASS (${checks} checks passed)`);
