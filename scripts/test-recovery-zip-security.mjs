#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import {
  extractZip,
  inspectRecoveryZip,
  RecoveryError,
} from "../src/platform/session-recovery.js";
import {
  CONTEXT_KIND,
  FORMAT_VERSION,
  ContextValidationError,
  validateContextStructure,
} from "../src/platform/export-context.js";

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-recovery-zip-security-"));
const results = [];
const check = (name, fn) => {
  try {
    fn();
    results.push(true);
    console.log(`PASS  ${name}`);
  } catch (error) {
    results.push(false);
    console.log(`FAIL  ${name} — ${String(error?.message || error).slice(0, 240)}`);
  }
};

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createZip(entries, { corruptCrc = false, declaredExpandedBytes = null } = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const item of entries) {
    const name = Buffer.from(item.name, "utf8");
    const data = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data || "");
    const method = item.method ?? 8;
    const compressed = method === 8 ? zlib.deflateRawSync(data) : data;
    const actualCrc = crc32(data);
    const entryCrc = corruptCrc ? (actualCrc ^ 0x01000000) >>> 0 : actualCrc;
    const expandedSize = item.declaredExpandedBytes ?? declaredExpandedBytes ?? data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(entryCrc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(expandedSize, 22);
    local.writeUInt16LE(name.length, 26);
    const localRecord = Buffer.concat([local, name, compressed]);
    localParts.push(localRecord);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // Unix, ZIP 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(entryCrc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(expandedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((item.unixMode ?? 0x81a4) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(Buffer.concat([central, name]));
    offset += localRecord.length;
  }
  const localArea = Buffer.concat(localParts);
  const centralArea = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralArea.length, 12);
  eocd.writeUInt32LE(localArea.length, 16);
  return Buffer.concat([localArea, centralArea, eocd]);
}

function writeArchive(name, entries, options) {
  const zipPath = path.join(tempRoot, name);
  fs.writeFileSync(zipPath, createZip(entries, options));
  return zipPath;
}

function captureError(fn) {
  try { fn(); } catch (error) { return error; }
  return null;
}

try {
  const validZip = writeArchive("valid.zip", [
    { name: "context.json", data: "{\"kind\":\"test\"}" },
    { name: "pages/home.html", data: "<h1>captured</h1>" },
  ]);
  const validDest = path.join(tempRoot, "valid-out");
  await extractZip(validZip, validDest);
  check("valid compressed ZIP entries extract byte-for-byte", () =>
    assert.equal(fs.readFileSync(path.join(validDest, "pages", "home.html"), "utf8"), "<h1>captured</h1>"));
  check("ZIP inventory reports bounded entries and expanded bytes", () => {
    const inventory = inspectRecoveryZip(validZip);
    assert.equal(inventory.entries.length, 2);
    assert.equal(inventory.expandedBytes, Buffer.byteLength("{\"kind\":\"test\"}") + Buffer.byteLength("<h1>captured</h1>"));
  });

  for (const name of ["../escaped.txt", "/absolute.txt", "folder\\escaped.txt", "C:/escaped.txt", "folder/../escaped.txt"]) {
    const zip = writeArchive(`unsafe-${crypto.randomUUID()}.zip`, [{ name, data: "must not escape" }]);
    check(`unsafe ZIP path rejected: ${JSON.stringify(name)}`, () => {
      const error = captureError(() => inspectRecoveryZip(zip));
      assert.ok(error instanceof RecoveryError);
    });
  }

  const traversalName = `escaped-${crypto.randomUUID()}.txt`;
  const traversalZip = writeArchive("traversal.zip", [{ name: `../${traversalName}`, data: "outside" }]);
  const traversalDest = path.join(tempRoot, "traversal-out");
  const traversalError = await extractZip(traversalZip, traversalDest).then(() => null, (error) => error);
  check("traversal archive cannot create a file beside the extraction root", () => {
    assert.ok(traversalError instanceof RecoveryError);
    assert.equal(fs.existsSync(path.join(tempRoot, traversalName)), false);
  });

  const duplicateZip = writeArchive("duplicate.zip", [
    { name: "Tree/File.txt", data: "first" },
    { name: "tree/file.TXT", data: "second" },
  ]);
  check("case-colliding duplicate paths are rejected before extraction", () =>
    assert.ok(captureError(() => inspectRecoveryZip(duplicateZip)) instanceof RecoveryError));
  const parentConflictZip = writeArchive("parent-conflict.zip", [
    { name: "parent/child.txt", data: "child" },
    { name: "parent", data: "file" },
  ]);
  check("file-versus-child path conflicts are rejected regardless of archive order", () =>
    assert.ok(captureError(() => inspectRecoveryZip(parentConflictZip)) instanceof RecoveryError));
  const parentFirstConflictZip = writeArchive("parent-first-conflict.zip", [
    { name: "parent", data: "file" },
    { name: "parent/child.txt", data: "child" },
  ]);
  check("a parent file is rejected when its child appears later in the archive", () =>
    assert.ok(captureError(() => inspectRecoveryZip(parentFirstConflictZip)) instanceof RecoveryError));
  const parentCaseConflictZip = writeArchive("parent-case-conflict.zip", [
    { name: "Folder/one.txt", data: "one" },
    { name: "folder/two.txt", data: "two" },
  ]);
  check("case-colliding parent directories are rejected across distinct children", () =>
    assert.ok(captureError(() => inspectRecoveryZip(parentCaseConflictZip)) instanceof RecoveryError));

  const symlinkZip = writeArchive("symlink.zip", [
    { name: "link", data: "target", unixMode: 0xa1ff },
  ]);
  check("Unix symbolic-link entries are rejected", () =>
    assert.ok(captureError(() => inspectRecoveryZip(symlinkZip)) instanceof RecoveryError));

  const bombZip = writeArchive("expanded-limit.zip", [
    { name: "large.bin", data: Buffer.alloc(32 * 1024, 0x41) },
  ]);
  check("declared ZIP expansion above the configured cap is rejected pre-extraction", () => {
    const error = captureError(() => inspectRecoveryZip(bombZip, { maxExpandedBytes: 1024 }));
    assert.equal(error?.status, 413);
  });

  const deceitfulZip = writeArchive("deceitful-size.zip", [
    { name: "large.bin", data: Buffer.alloc(32 * 1024, 0x42), declaredExpandedBytes: 1 },
  ]);
  const deceitfulDest = path.join(tempRoot, "deceitful-out");
  const deceitfulError = await extractZip(deceitfulZip, deceitfulDest, { maxExpandedBytes: 1024 }).then(() => null, (error) => error);
  check("actual DEFLATE output exceeding declared size is stopped and removed", () => {
    assert.ok(deceitfulError instanceof RecoveryError);
    assert.equal(fs.existsSync(path.join(deceitfulDest, "large.bin")), false);
  });

  const crcZip = writeArchive("bad-crc.zip", [{ name: "file.txt", data: "validated payload" }], { corruptCrc: true });
  const crcDest = path.join(tempRoot, "bad-crc-out");
  const crcError = await extractZip(crcZip, crcDest).then(() => null, (error) => error);
  check("entry CRC mismatch is rejected and the partial file is removed", () => {
    assert.ok(crcError instanceof RecoveryError);
    assert.equal(fs.existsSync(path.join(crcDest, "file.txt")), false);
  });

  const oversizedContextZip = writeArchive("oversized-context.zip", [
    { name: "context.json", data: "x".repeat(33) },
  ]);
  const oversizedContextDest = path.join(tempRoot, "oversized-context-out");
  const oversizedContextError = await extractZip(oversizedContextZip, oversizedContextDest, {
    maxContextBytes: 32,
  }).then(() => null, (error) => error);
  check("root context.json is rejected above its parsing limit before extraction", () => {
    assert.equal(oversizedContextError?.status, 413);
    assert.equal(fs.existsSync(oversizedContextDest), false);
  });

  const contextFixture = {
    kind: CONTEXT_KIND,
    formatVersion: FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    task: { jobId: "source-job", originalUrl: "https://example.test/" },
    evidence: {
      algorithm: "sha256",
      pointers: [{ path: "pages/home.html", sha256: "a".repeat(64), bytes: 1 }],
    },
    config: { env: {} },
    partialState: {},
    resumePlan: { steps: [] },
  };
  const duplicateContext = structuredClone(contextFixture);
  duplicateContext.evidence.pointers.push({ ...duplicateContext.evidence.pointers[0] });
  const duplicateContextError = captureError(() => validateContextStructure(duplicateContext));
  check("duplicate evidence paths are rejected before repeated file hashing", () =>
    assert.ok(duplicateContextError instanceof ContextValidationError));
  const aliasedContext = structuredClone(contextFixture);
  aliasedContext.evidence.pointers.push({ ...aliasedContext.evidence.pointers[0], path: "PAGES//home.html" });
  const aliasedContextError = captureError(() => validateContextStructure(aliasedContext));
  check("case and separator aliases of evidence paths are rejected", () =>
    assert.ok(aliasedContextError instanceof ContextValidationError));
  const oversizedPointerContext = structuredClone(contextFixture);
  oversizedPointerContext.evidence.pointers = Array.from({ length: 50_001 }, (_, i) => ({
    path: `pages/${i}.html`,
    sha256: "a".repeat(64),
    bytes: 0,
  }));
  const oversizedPointerContextError = captureError(() => validateContextStructure(oversizedPointerContext));
  check("evidence pointer count is bounded before per-file validation and hashing", () =>
    assert.ok(oversizedPointerContextError instanceof ContextValidationError));

  const entryCountZip = writeArchive("entry-count.zip", [
    { name: "one.txt", data: "1" },
    { name: "two.txt", data: "2" },
  ]);
  check("ZIP entry count is bounded", () => {
    const error = captureError(() => inspectRecoveryZip(entryCountZip, { maxEntries: 1 }));
    assert.equal(error?.status, 413);
  });
  const maxEntryArchive = writeArchive("max-entry-archive.zip", Array.from({ length: 50_000 }, (_, i) => ({
    name: `many-${String(i).padStart(5, "0")}.txt`,
    data: "x",
    method: 0,
  })));
  check("maximum-size valid ZIP inventory completes with bounded path-tree work", () =>
    assert.equal(inspectRecoveryZip(maxEntryArchive).entries.length, 50_000));

  const failed = results.filter((result) => !result).length;
  console.log(`\n${results.length - failed}/${results.length} ZIP security checks passed`);
  process.exitCode = failed ? 1 : 0;
} finally {
  const absoluteTemp = path.resolve(os.tmpdir());
  const absoluteRoot = path.resolve(tempRoot);
  if (!absoluteRoot.startsWith(absoluteTemp + path.sep)) {
    throw new Error("refusing to remove recovery ZIP test data outside the OS temp directory");
  }
  fs.rmSync(absoluteRoot, { recursive: true, force: true });
}
