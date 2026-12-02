// Session recovery (task 4.5.3): import an exported package (the one-click
// export ZIP + its context.json) and resume the pipeline from where the export
// left off.
//
// Flow (all REAL — no mock file formats, no simulated zips):
//   1. POST /api/recovery/import  (auth + tenant-scoped) — accepts the raw
//      export ZIP (application/zip). The package is extracted, context.json is
//      validated structurally, its canonical-integrity digest is re-verified
//      (any post-export modification → reject), and EVERY evidence pointer is
//      validated hash-for-hash against the extracted files (fail-closed: one
//      missing or tampered file rejects the whole package; nothing is
//      materialized on failure).
//   2. A recoverable task shell is recreated: exploration artifacts land under
//      the caller's tenant scope (artifacts/<orgId>/<newJobId>/ for org
//      callers, artifacts/<newJobId>/ legacy root for personal scope), the
//      manifest is re-keyed to the new job id with a recovery lifecycle header,
//      and the project tree is restored when reconstruction was already
//      complete at export time.
//   3. POST /api/recovery/:jobId/resume (owner-scoped) — re-derives the CURRENT
//      partial state from disk and re-runs the remaining stages
//      (exploration → reconstruction → verification) to completion. Session
//      credentials were shredded at export (spec §10) — resumed exploration
//      runs from the recorded URL WITHOUT cookies/storage, which the resume
//      plan states explicitly. The URL is re-validated through the same
//      SSRF guard (src/security/url-guard.js) a fresh job would go through —
//      the imported context is untrusted input, never trusted routing data.
//
// Router mount (src/platform/server.js is INTEGRATOR-OWNED):
//   app.use("/api/recovery", createRecoveryRouter({ authRequired, tenantScope: resolveTenantScope }));
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflateRaw } from "node:zlib";
import { Router } from "express";
import { authRequired as defaultAuthRequired } from "../auth/auth-middleware.js";
import { withTransaction } from "../database/client.js";
import { validatePublicUrl } from "../security/url-guard.js";
import { assertTargetAuthorization } from "../security/target-authorization.js";
import {
  normClock, writeLifecycle, expiryFor, writeIntegrityManifest, INTEGRITY_MANIFEST_NAME,
  assertArtifactDirectoryPath, isSafeArtifactSegment, RECOVERY_STAGING_DIRNAME,
} from "../storage/artifact-lifecycle.js";
import {
  CONTEXT_FILE,
  validateContextStructure, verifyContextIntegrity, validateEvidenceHashes,
  derivePartialState, buildResumePlan, ContextValidationError,
} from "./export-context.js";

export class RecoveryError extends Error {
  constructor(message, { status = 400, detail = null } = {}) {
    super(message);
    this.name = "RecoveryError";
    this.status = status;
    this.detail = detail;
  }
}

export const DEFAULT_RECOVERY_UPLOAD_LIMIT_BYTES = 1024 * 1024 * 1024;
export const DEFAULT_RECOVERY_EXPANDED_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_RECOVERY_ARCHIVE_ENTRY_LIMIT = 50_000;
export const DEFAULT_RECOVERY_CONTEXT_LIMIT_BYTES = 16 * 1024 * 1024;
export const DEFAULT_RECOVERY_CONCURRENT_IMPORT_LIMIT = 1;
export const DEFAULT_RECOVERY_UPLOAD_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_RECOVERY_UPLOAD_DURATION_LIMIT_MS = 15 * 60_000;
export const DEFAULT_RECOVERY_TRANSACTION_LIMIT_BYTES = 64 * 1024 * 1024;
const MAX_RECOVERY_TIMER_MS = 2_147_483_647;
const MAX_RECOVERY_ZIP_DIRECTORY_BYTES = 64 * 1024 * 1024;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_SIGNATURE = 0x04034b50;

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < CRC32_TABLE.length; i++) {
  let value = i;
  for (let bit = 0; bit < 8; bit++) value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
  CRC32_TABLE[i] = value >>> 0;
}

function readZipBytes(fd, length, position) {
  const buffer = Buffer.alloc(length);
  let bytesRead = 0;
  while (bytesRead < length) {
    const result = fs.readSync(fd, buffer, bytesRead, length - bytesRead, position + bytesRead);
    if (result === 0) throw new RecoveryError("recovery ZIP is truncated", { status: 400 });
    bytesRead += result;
  }
  return buffer;
}

function safeZipEntryPath(rawName) {
  if (
    typeof rawName !== "string" ||
    !rawName ||
    rawName.length > 4096 ||
    rawName.startsWith("/") ||
    rawName.includes("\\") ||
    rawName.includes(":") ||
    /[\0-\x1f\x7f]/.test(rawName)
  ) {
    throw new RecoveryError("recovery ZIP contains an unsafe entry path", { status: 400 });
  }
  const directory = rawName.endsWith("/");
  const pathName = directory ? rawName.slice(0, -1) : rawName;
  const segments = pathName.split("/");
  if (
    !pathName ||
    segments.some((segment) =>
      !segment ||
      segment === "." ||
      segment === ".." ||
      /[. ]$/.test(segment) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(segment)
    )
  ) {
    throw new RecoveryError("recovery ZIP contains an unsafe entry path", { status: 400 });
  }
  return { pathName, segments, directory };
}

function validateZipEntryTree(entries) {
  const root = { children: new Map(), kind: null, segment: null };
  for (const entry of entries) {
    let node = root;
    for (const segment of entry.segments) {
      if (node.kind === "file") {
        throw new RecoveryError("recovery ZIP file path conflicts with a parent directory", { status: 400 });
      }
      const foldedSegment = segment.toLowerCase();
      let child = node.children.get(foldedSegment);
      if (!child) {
        child = { children: new Map(), kind: null, segment };
        node.children.set(foldedSegment, child);
      } else if (child.segment !== segment) {
        throw new RecoveryError("recovery ZIP contains case-colliding paths", { status: 400 });
      }
      node = child;
    }
    if (node.kind) {
      throw new RecoveryError("recovery ZIP contains duplicate or case-colliding paths", { status: 400 });
    }
    if (!entry.directory && node.children.size > 0) {
      throw new RecoveryError("recovery ZIP file path conflicts with a child entry", { status: 400 });
    }
    node.kind = entry.directory ? "directory" : "file";
  }
}

export function inspectRecoveryZip(zipPath, {
  maxEntries = DEFAULT_RECOVERY_ARCHIVE_ENTRY_LIMIT,
  maxExpandedBytes = DEFAULT_RECOVERY_EXPANDED_LIMIT_BYTES,
  maxArchiveBytes = DEFAULT_RECOVERY_UPLOAD_LIMIT_BYTES,
  maxContextBytes = DEFAULT_RECOVERY_CONTEXT_LIMIT_BYTES,
} = {}) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new Error("inspectRecoveryZip: maxEntries must be a positive safe integer");
  }
  if (!Number.isSafeInteger(maxExpandedBytes) || maxExpandedBytes < 1) {
    throw new Error("inspectRecoveryZip: maxExpandedBytes must be a positive safe integer");
  }
  if (!Number.isSafeInteger(maxArchiveBytes) || maxArchiveBytes < 1) {
    throw new Error("inspectRecoveryZip: maxArchiveBytes must be a positive safe integer");
  }
  if (!Number.isSafeInteger(maxContextBytes) || maxContextBytes < 1) {
    throw new Error("inspectRecoveryZip: maxContextBytes must be a positive safe integer");
  }
  const fd = fs.openSync(zipPath, "r");
  try {
    const fileSize = fs.fstatSync(fd).size;
    if (!Number.isSafeInteger(fileSize) || fileSize < 22) {
      throw new RecoveryError("recovery ZIP is too short", { status: 400 });
    }
    if (fileSize > maxArchiveBytes) {
      throw new RecoveryError(`recovery ZIP exceeds the ${maxArchiveBytes}-byte archive limit`, { status: 413 });
    }
    const tailLength = Math.min(fileSize, 22 + 0xffff);
    const tailOffset = fileSize - tailLength;
    const tail = readZipBytes(fd, tailLength, tailOffset);
    let eocdOffsetInTail = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) !== ZIP_EOCD_SIGNATURE) continue;
      const commentLength = tail.readUInt16LE(i + 20);
      if (i + 22 + commentLength === tail.length) {
        eocdOffsetInTail = i;
        break;
      }
    }
    if (eocdOffsetInTail < 0) {
      throw new RecoveryError("recovery ZIP end record is missing or malformed", { status: 400 });
    }

    const eocd = tail.subarray(eocdOffsetInTail);
    const diskNumber = eocd.readUInt16LE(4);
    const centralDisk = eocd.readUInt16LE(6);
    const diskEntries = eocd.readUInt16LE(8);
    const entryCount = eocd.readUInt16LE(10);
    const directoryBytes = eocd.readUInt32LE(12);
    const directoryOffset = eocd.readUInt32LE(16);
    const eocdAbsoluteOffset = tailOffset + eocdOffsetInTail;

    if (
      diskNumber !== 0 ||
      centralDisk !== 0 ||
      diskEntries !== entryCount ||
      entryCount === 0xffff ||
      directoryBytes === 0xffffffff ||
      directoryOffset === 0xffffffff
    ) {
      throw new RecoveryError("recovery ZIP uses an unsupported multi-disk or ZIP64 layout", { status: 400 });
    }
    if (entryCount > maxEntries) {
      throw new RecoveryError(`recovery ZIP exceeds the ${maxEntries}-entry limit`, { status: 413 });
    }
    if (directoryBytes > MAX_RECOVERY_ZIP_DIRECTORY_BYTES) {
      throw new RecoveryError("recovery ZIP directory exceeds the parser limit", { status: 413 });
    }
    const directoryEnd = directoryOffset + directoryBytes;
    if (
      directoryOffset > fileSize ||
      directoryEnd !== eocdAbsoluteOffset ||
      directoryEnd > fileSize
    ) {
      throw new RecoveryError("recovery ZIP directory bounds are invalid", { status: 400 });
    }

    const entries = [];
    let cursor = directoryOffset;
    let totalExpandedBytes = 0;
    for (let index = 0; index < entryCount; index++) {
      const header = readZipBytes(fd, 46, cursor);
      if (header.readUInt32LE(0) !== ZIP_CENTRAL_SIGNATURE) {
        throw new RecoveryError("recovery ZIP directory entry is malformed", { status: 400 });
      }
      const madeBy = header.readUInt16LE(4);
      const flags = header.readUInt16LE(8);
      const method = header.readUInt16LE(10);
      const crc32 = header.readUInt32LE(16);
      const compressedBytes = header.readUInt32LE(20);
      const expandedBytes = header.readUInt32LE(24);
      const nameLength = header.readUInt16LE(28);
      const extraLength = header.readUInt16LE(30);
      const commentLength = header.readUInt16LE(32);
      const startDisk = header.readUInt16LE(34);
      const externalAttributes = header.readUInt32LE(38);
      const localHeaderOffset = header.readUInt32LE(42);
      const recordBytes = 46 + nameLength + extraLength + commentLength;
      if (
        !nameLength ||
        nameLength > 4096 ||
        cursor + recordBytes > directoryEnd ||
        startDisk !== 0 ||
        compressedBytes === 0xffffffff ||
        expandedBytes === 0xffffffff ||
        localHeaderOffset === 0xffffffff
      ) {
        throw new RecoveryError("recovery ZIP entry exceeds supported bounds", { status: 400 });
      }
      if (flags & 0x2061) {
        throw new RecoveryError("encrypted or patched recovery ZIP entries are not supported", { status: 400 });
      }
      if (method !== 0 && method !== 8) {
        throw new RecoveryError("recovery ZIP uses an unsupported compression method", { status: 400 });
      }

      const nameBytes = readZipBytes(fd, nameLength, cursor + 46);
      let rawName;
      try {
        if (!(flags & 0x0800) && nameBytes.some((byte) => byte > 0x7f)) {
          throw new Error("non-UTF-8 name without UTF-8 flag");
        }
        rawName = new TextDecoder("utf-8", { fatal: true }).decode(nameBytes);
      } catch {
        throw new RecoveryError("recovery ZIP contains an invalid entry name", { status: 400 });
      }
      const safePath = safeZipEntryPath(rawName);
      const unixMode = madeBy >>> 8 === 3 ? externalAttributes >>> 16 : 0;
      const unixType = unixMode & 0xf000;
      if (unixType === 0xa000 || (unixType !== 0 && unixType !== 0x8000 && unixType !== 0x4000)) {
        throw new RecoveryError("recovery ZIP contains a link or special filesystem entry", { status: 400 });
      }
      const dosAttributes = externalAttributes & 0xff;
      const directory = safePath.directory || unixType === 0x4000 || Boolean(dosAttributes & 0x10);
      if (directory && (compressedBytes !== 0 || expandedBytes !== 0)) {
        throw new RecoveryError("recovery ZIP directory entry contains file data", { status: 400 });
      }
      if (!directory && safePath.pathName === CONTEXT_FILE && expandedBytes > maxContextBytes) {
        throw new RecoveryError(`recovery ZIP ${CONTEXT_FILE} exceeds the ${maxContextBytes}-byte context limit`, { status: 413 });
      }

      totalExpandedBytes += expandedBytes;
      if (!Number.isSafeInteger(totalExpandedBytes) || totalExpandedBytes > maxExpandedBytes) {
        throw new RecoveryError(`recovery ZIP exceeds the ${maxExpandedBytes}-byte expanded-size limit`, { status: 413 });
      }

      if (!Number.isSafeInteger(localHeaderOffset) || localHeaderOffset + 30 > directoryOffset) {
        throw new RecoveryError("recovery ZIP local entry offset is invalid", { status: 400 });
      }
      const localHeader = readZipBytes(fd, 30, localHeaderOffset);
      if (localHeader.readUInt32LE(0) !== ZIP_LOCAL_SIGNATURE) {
        throw new RecoveryError("recovery ZIP local entry is malformed", { status: 400 });
      }
      const localFlags = localHeader.readUInt16LE(6);
      const localMethod = localHeader.readUInt16LE(8);
      const localCrc32 = localHeader.readUInt32LE(14);
      const localCompressedBytes = localHeader.readUInt32LE(18);
      const localExpandedBytes = localHeader.readUInt32LE(22);
      const localNameLength = localHeader.readUInt16LE(26);
      const localExtraLength = localHeader.readUInt16LE(28);
      const dataOffset = localHeaderOffset + 30 + localNameLength + localExtraLength;
      const dataEnd = dataOffset + compressedBytes;
      if (
        localFlags !== flags ||
        localMethod !== method ||
        localNameLength !== nameLength ||
        dataOffset < localHeaderOffset ||
        dataEnd > directoryOffset
      ) {
        throw new RecoveryError("recovery ZIP local entry bounds are invalid", { status: 400 });
      }
      if (
        (!(flags & 0x0008) && (
          localCrc32 !== crc32 ||
          localCompressedBytes !== compressedBytes ||
          localExpandedBytes !== expandedBytes
        )) ||
        ((flags & 0x0008) && (
          (localCrc32 !== 0 && localCrc32 !== crc32) ||
          (localCompressedBytes !== 0 && localCompressedBytes !== compressedBytes) ||
          (localExpandedBytes !== 0 && localExpandedBytes !== expandedBytes)
        ))
      ) {
        throw new RecoveryError("recovery ZIP local and directory sizes do not match", { status: 400 });
      }
      const localNameBytes = readZipBytes(fd, localNameLength, localHeaderOffset + 30);
      if (!localNameBytes.equals(nameBytes)) {
        throw new RecoveryError("recovery ZIP local and directory names do not match", { status: 400 });
      }
      if (method === 0 && compressedBytes !== expandedBytes) {
        throw new RecoveryError("recovery ZIP stored entry has inconsistent sizes", { status: 400 });
      }
      entries.push({
        ...safePath,
        directory,
        flags,
        method,
        crc32,
        compressedBytes,
        expandedBytes,
        dataOffset,
      });
      cursor += recordBytes;
    }
    if (cursor !== directoryEnd) {
      throw new RecoveryError("recovery ZIP directory has unexpected trailing data", { status: 400 });
    }
    validateZipEntryTree(entries);
    return { entries, expandedBytes: totalExpandedBytes };
  } finally {
    fs.closeSync(fd);
  }
}

function createCrc32Transform(entry, expandedState, maxExpandedBytes) {
  let crc = 0xffffffff;
  let bytes = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      const nextBytes = bytes + chunk.length;
      const nextTotal = expandedState.bytes + chunk.length;
      if (nextBytes > entry.expandedBytes || nextTotal > maxExpandedBytes) {
        callback(new RecoveryError("recovery ZIP expanded beyond its declared safety limit", { status: 413 }));
        return;
      }
      bytes = nextBytes;
      expandedState.bytes = nextTotal;
      for (const byte of chunk) crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
      callback(null, chunk);
    },
    flush(callback) {
      if (bytes !== entry.expandedBytes || ((crc ^ 0xffffffff) >>> 0) !== entry.crc32) {
        callback(new RecoveryError("recovery ZIP entry failed size or CRC validation", { status: 400 }));
        return;
      }
      callback();
    },
  });
}

export async function extractZip(zipPath, destDir, limits = {}) {
  const maxEntries = limits.maxEntries ?? DEFAULT_RECOVERY_ARCHIVE_ENTRY_LIMIT;
  const maxExpandedBytes = limits.maxExpandedBytes ?? DEFAULT_RECOVERY_EXPANDED_LIMIT_BYTES;
  const maxArchiveBytes = limits.maxArchiveBytes ?? DEFAULT_RECOVERY_UPLOAD_LIMIT_BYTES;
  const maxContextBytes = limits.maxContextBytes ?? DEFAULT_RECOVERY_CONTEXT_LIMIT_BYTES;
  const inspected = inspectRecoveryZip(zipPath, { maxEntries, maxExpandedBytes, maxArchiveBytes, maxContextBytes });
  const expandedState = { bytes: 0 };
  fs.mkdirSync(destDir, { recursive: true });

  for (const entry of inspected.entries) {
    const outputPath = path.join(destDir, ...entry.segments);
    if (!path.resolve(outputPath).startsWith(path.resolve(destDir) + path.sep) && path.resolve(outputPath) !== path.resolve(destDir)) {
      throw new RecoveryError("recovery ZIP entry escapes the extraction directory", { status: 400 });
    }
    if (entry.directory) {
      fs.mkdirSync(outputPath, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    const output = fs.createWriteStream(outputPath, { flags: "wx", mode: 0o600 });
    const input = entry.compressedBytes > 0
      ? fs.createReadStream(zipPath, { start: entry.dataOffset, end: entry.dataOffset + entry.compressedBytes - 1 })
      : Readable.from([]);
    const inflater = entry.method === 8 ? createInflateRaw() : new Transform({
      transform(chunk, _encoding, callback) { callback(null, chunk); },
    });
    try {
      await pipeline(input, inflater, createCrc32Transform(entry, expandedState, maxExpandedBytes), output);
    } catch (error) {
      try { fs.rmSync(outputPath, { force: true }); } catch {}
      if (error instanceof RecoveryError) throw error;
      throw new RecoveryError(`recovery ZIP extraction failed: ${String(error?.message || error).slice(0, 160)}`, { status: 400 });
    }
  }
  if (expandedState.bytes !== inspected.expandedBytes) {
    throw new RecoveryError("recovery ZIP expanded-size inventory does not match", { status: 400 });
  }
  return destDir;
}

function rejectRecoveryUpload(req, res, status, message) {
  if (res.headersSent) return;
  res.set("Connection", "close");
  res.once("finish", () => {
    if (!req.socket.destroyed) req.socket.destroy();
  });
  res.status(status).json({ error: message });
}

function recoveryUploadReceiver({ maxBytes, tempDir, maxIdleMs, maxDurationMs }) {
  const allowedTypes = new Set([
    "application/zip",
    "application/octet-stream",
    "application/x-zip-compressed",
  ]);

  return (req, res, next) => {
    const contentType = String(req.headers["content-type"] || "")
      .split(";", 1)[0]
      .trim()
      .toLowerCase();
    if (!allowedTypes.has(contentType)) {
      return rejectRecoveryUpload(req, res, 400, "ZIP body required — send the exported package as application/zip");
    }

    const declaredLength = req.headers["content-length"];
    if (declaredLength !== undefined) {
      if (!/^\d+$/.test(String(declaredLength))) {
        return rejectRecoveryUpload(req, res, 400, "invalid recovery upload content length");
      }
      if (BigInt(declaredLength) > BigInt(maxBytes)) {
        return rejectRecoveryUpload(req, res, 413, `recovery ZIP exceeds the ${maxBytes}-byte upload limit`);
      }
    }

    const zipPath = path.join(
      tempDir,
      `recovery-import-${process.pid}-${crypto.randomBytes(12).toString("hex")}.zip`,
    );
    let fd;
    try {
      fs.mkdirSync(tempDir, { recursive: true });
      fd = fs.openSync(zipPath, "wx", 0o600);
    } catch (error) {
      return next(error);
    }

    const output = fs.createWriteStream(zipPath, { fd, autoClose: true });
    let bytes = 0;
    let rejected = false;
    let finished = false;
    let closed = false;
    let continued = false;
    let idleTimer = null;
    let durationTimer = null;

    const removePartialFile = () => {
      try { fs.rmSync(zipPath, { force: true }); } catch {}
    };
    const clearUploadTimers = () => {
      clearTimeout(idleTimer);
      clearTimeout(durationTimer);
      idleTimer = null;
      durationTimer = null;
    };
    const rejectAndClose = (status, message) => {
      if (rejected) return;
      rejected = true;
      clearUploadTimers();
      req.pause();
      const finishRejection = () => {
        removePartialFile();
        if (!req.aborted) rejectRecoveryUpload(req, res, status, message);
      };
      if (output.closed) finishRejection();
      else output.once("close", finishRejection);
      output.destroy();
    };
    const refreshIdleTimer = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(
        () => rejectAndClose(408, "recovery ZIP upload timed out while waiting for request data"),
        maxIdleMs,
      );
      idleTimer.unref?.();
    };
    const continueWhenClosed = () => {
      if (!finished || !closed || rejected || continued) return;
      continued = true;
      clearUploadTimers();
      if (bytes === 0) {
        removePartialFile();
        res.status(400).json({ error: "ZIP body required — send the exported package as application/zip" });
        return;
      }
      req.recoveryZipPath = zipPath;
      req.recoveryZipBytes = bytes;
      next();
    };

    refreshIdleTimer();
    durationTimer = setTimeout(
      () => rejectAndClose(408, "recovery ZIP upload exceeded its maximum duration"),
      maxDurationMs,
    );
    durationTimer.unref?.();
    output.on("drain", () => {
      if (!rejected) req.resume();
    });
    output.on("error", () => {
      if (rejected) return;
      rejectAndClose(500, "recovery upload could not be stored");
    });
    output.on("finish", () => {
      finished = true;
      continueWhenClosed();
    });
    output.on("close", () => {
      closed = true;
      continueWhenClosed();
    });

    req.on("data", (chunk) => {
      if (rejected) return;
      refreshIdleTimer();
      bytes += chunk.length;
      if (bytes > maxBytes) {
        rejectAndClose(413, `recovery ZIP exceeds the ${maxBytes}-byte upload limit`);
        return;
      }
      if (!output.write(chunk)) req.pause();
    });
    req.on("end", () => {
      if (rejected) return;
      clearUploadTimers();
      if (!req.complete) {
        rejectAndClose(400, "recovery ZIP upload ended before the request was complete");
        return;
      }
      output.end();
    });
    req.on("aborted", () => {
      if (rejected) return;
      rejected = true;
      clearUploadTimers();
      const cleanup = () => {
        removePartialFile();
        req.releaseRecoveryImportSlot?.();
      };
      if (output.closed) cleanup();
      else output.once("close", cleanup);
      output.destroy();
    });
    req.on("error", (error) => {
      if (rejected) return;
      rejected = true;
      clearUploadTimers();
      if (output.closed) removePartialFile();
      else output.once("close", removePartialFile);
      output.destroy();
      next(error);
    });
  };
}

// ---------- paths + shell registry (platform-data/recovery/<jobId>.json) ----------

export function recoveryDir(base = process.cwd()) {
  return path.join(base, "platform-data", "recovery");
}
export function recoveryShellPath(jobId, base = process.cwd()) {
  if (!isSafeArtifactSegment(jobId)) throw new Error("recovery job id must be a safe path segment");
  return path.join(recoveryDir(base), `${jobId}.json`);
}
export function recoveryTransactionPath(jobId, base = process.cwd()) {
  if (!isSafeArtifactSegment(jobId)) throw new Error("recovery job id must be a safe path segment");
  return path.join(recoveryDir(base), `${jobId}.txn`);
}

function ensureRecoveryDirectory(base = process.cwd(), { create = false } = {}) {
  const platformDataDir = path.resolve(base, "platform-data");
  const directory = path.resolve(recoveryDir(base));
  for (const candidate of [platformDataDir, directory]) {
    if (create) {
      try { fs.mkdirSync(candidate, { mode: 0o700 }); }
      catch (error) { if (error?.code !== "EEXIST") throw error; }
    }
    const stat = fs.lstatSync(candidate);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("recovery registry path contains a redirected directory");
    }
    if (create && candidate === directory && process.platform !== "win32") fs.chmodSync(candidate, 0o700);
  }
  return directory;
}

function readRecoveryShellAtPath(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function loadRecoveryShell(jobId, base = process.cwd()) {
  try {
    const directory = ensureRecoveryDirectory(base);
    return readRecoveryShellAtPath(path.join(directory, path.basename(recoveryShellPath(jobId, base))));
  } catch { return null; }
}

function atomicWriteRecoveryJson(target, value, {
  exclusive = true,
  temporaryPath = null,
  failpointAfterCreate = null,
  failpointAfterWrite = null,
} = {}) {
  const base = path.dirname(path.dirname(path.dirname(path.resolve(target))));
  const directory = ensureRecoveryDirectory(base, { create: true });
  if (path.dirname(path.resolve(target)) !== directory) {
    throw new Error("recovery registry file must be directly inside the recovery directory");
  }
  const targetStat = (() => {
    try { return fs.lstatSync(target); }
    catch (error) { if (error?.code === "ENOENT") return null; throw error; }
  })();
  if (targetStat && (!targetStat.isFile() || targetStat.isSymbolicLink())) {
    throw new Error("recovery registry target is not a regular file");
  }

  const temp = temporaryPath || `${target}.${process.pid}.${crypto.randomBytes(12).toString("hex")}.tmp`;
  if (path.dirname(path.resolve(temp)) !== directory) {
    throw new Error("recovery registry temporary file must be in the recovery directory");
  }
  let fd = null;
  let temporaryCreated = false;
  try {
    fd = fs.openSync(temp, exclusive ? "wx" : "w", 0o600);
    temporaryCreated = true;
    if (failpointAfterCreate) recoveryTestFailpoint(failpointAfterCreate);
    fs.writeFileSync(fd, JSON.stringify(value, null, 2));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    if (failpointAfterWrite) recoveryTestFailpoint(failpointAfterWrite);
    fs.renameSync(temp, target);
  } catch (error) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    if (temporaryCreated) {
      try { fs.rmSync(temp, { force: true }); } catch {}
    }
    throw error;
  }
}

export function saveRecoveryShell(shell, base = process.cwd(), { testFailpoint = null } = {}) {
  if (!shell || !isSafeArtifactSegment(shell.jobId)) throw new Error("recovery shell job id must be a safe path segment");
  atomicWriteRecoveryJson(recoveryShellPath(shell.jobId, base), shell, {
    failpointAfterWrite: testFailpoint,
  });
  return shell;
}
export function listRecoveryShells(base = process.cwd()) {
  let names;
  let directory;
  try {
    directory = ensureRecoveryDirectory(base);
    names = fs.readdirSync(directory);
  } catch { return []; }
  return names
    .filter((name) => name.endsWith(".json") && isSafeArtifactSegment(name.slice(0, -5)))
    .map((name) => readRecoveryShellAtPath(path.join(directory, name)))
    .filter((shell) => shell && isSafeArtifactSegment(shell.jobId));
}
export function deleteRecoveryShell(jobId, base = process.cwd()) {
  try { fs.rmSync(recoveryShellPath(jobId, base), { force: true }); return true; } catch { return false; }
}

const RECOVERY_TRANSACTION_FORMAT_VERSION = 1;
const RECOVERY_MANIFEST_TEMP_NAME = ".manifest.recovery.tmp";
const RECOVERY_TEST_CHILD_ARGS = new Set(["--child-import", "--child-shell-update"]);

function recoveryTestFailpoint(name) {
  const explicitTestChild = process.env.NODE_ENV === "test" &&
    RECOVERY_TEST_CHILD_ARGS.has(process.argv[2]);
  if (explicitTestChild && process.env.CLONER_RECOVERY_TEST_FAILPOINT === name) {
    process.exit(73);
  }
}

function recoveryPathEquals(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function lstatIfPresent(file) {
  try { return fs.lstatSync(file); }
  catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }
}

function requireRecoveryRegularFile(file, { allowMissing = false } = {}) {
  const stat = lstatIfPresent(file);
  if (!stat && allowMissing) return null;
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) {
    throw new RecoveryError("recovery transaction references an unsafe file");
  }
  return stat;
}

function requireRecoveryDirectory(file, { allowMissing = false } = {}) {
  const stat = lstatIfPresent(file);
  if (!stat && allowMissing) return null;
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
    throw new RecoveryError("recovery transaction references an unsafe directory");
  }
  return stat;
}

function isCanonicalRecoveryTimestamp(value) {
  if (typeof value !== "string") return false;
  try { return new Date(value).toISOString() === value; }
  catch { return false; }
}

function validateRecoveryOwner(owner, orgId) {
  return Boolean(
    owner &&
    typeof owner === "object" &&
    !Array.isArray(owner) &&
    isSafeArtifactSegment(owner.userId) &&
    (owner.orgId == null || (
      typeof owner.orgId === "string" &&
      owner.orgId.length <= 64 &&
      isSafeArtifactSegment(owner.orgId)
    )) &&
    (owner.orgId || null) === (orgId || null)
  );
}

function validateRecoveryShellDescriptor(shell, journal, { initial = false } = {}) {
  return Boolean(
    shell &&
    typeof shell === "object" &&
    !Array.isArray(shell) &&
    shell.kind === "recovery-shell" &&
    shell.jobId === journal.jobId &&
    validateRecoveryOwner(shell.owner, journal.orgId) &&
    shell.owner.userId === journal.owner.userId &&
    shell.orgId === (journal.orgId || null) &&
    typeof shell.artifactsDir === "string" &&
    typeof shell.projectDir === "string" &&
    recoveryPathEquals(shell.artifactsDir, journal.artifactsDir) &&
    recoveryPathEquals(shell.projectDir, journal.projectDir) &&
    shell.projectRestored === journal.projectRestored &&
    typeof shell.status === "string" &&
    (!initial || shell.status === "recoverable") &&
    Array.isArray(shell.history)
  );
}

function validateRecoveryLifecyclePatch(patch, journal) {
  return Boolean(
    patch &&
    typeof patch === "object" &&
    !Array.isArray(patch) &&
    patch.jobId === journal.jobId &&
    (patch.orgId == null || typeof patch.orgId === "string") &&
    patch.orgId === (journal.orgId || null) &&
    (patch.recoveredFrom == null || isSafeArtifactSegment(patch.recoveredFrom)) &&
    isCanonicalRecoveryTimestamp(patch.recoveredAt) &&
    patch.lifecycleState === "active" &&
    patch.retentionClass === "completed" &&
    patch.pinned === false &&
    isCanonicalRecoveryTimestamp(patch.expiresAt)
  );
}

function validateRecoveryTransactionPaths(journal, base) {
  const artifactsBase = path.resolve(base, "artifacts");
  const stagingRoot = path.join(artifactsBase, RECOVERY_STAGING_DIRNAME);
  const expectedArtifactRoot = journal.orgId
    ? path.join(artifactsBase, journal.orgId)
    : artifactsBase;
  const expectedArtifactsDir = path.join(expectedArtifactRoot, journal.jobId);
  const expectedProjectDir = `${expectedArtifactsDir}-project`;
  const stagingDir = path.resolve(journal.stagingDir);
  const stagingName = path.basename(stagingDir);

  if (
    !path.isAbsolute(journal.stagingDir) ||
    !path.isAbsolute(journal.artifactsDir) ||
    !path.isAbsolute(journal.projectDir) ||
    path.normalize(journal.stagingDir) !== journal.stagingDir ||
    path.normalize(journal.artifactsDir) !== journal.artifactsDir ||
    path.normalize(journal.projectDir) !== journal.projectDir ||
    !recoveryPathEquals(path.dirname(stagingDir), stagingRoot) ||
    !stagingName.startsWith("import-") ||
    stagingName.length <= "import-".length ||
    !isSafeArtifactSegment(stagingName) ||
    !recoveryPathEquals(journal.artifactsDir, expectedArtifactsDir) ||
    !recoveryPathEquals(journal.projectDir, expectedProjectDir)
  ) {
    throw new RecoveryError("recovery transaction paths do not match the expected artifact layout");
  }

  assertArtifactDirectoryPath(artifactsBase, artifactsBase);
  assertArtifactDirectoryPath(artifactsBase, stagingDir, { allowMissing: true });
  assertArtifactDirectoryPath(artifactsBase, path.join(stagingDir, "project"), { allowMissing: true });
  assertArtifactDirectoryPath(artifactsBase, expectedArtifactsDir, { allowMissing: true });
  assertArtifactDirectoryPath(artifactsBase, expectedProjectDir, { allowMissing: true });
  requireRecoveryDirectory(stagingDir, { allowMissing: true });
  requireRecoveryDirectory(path.join(stagingDir, "project"), { allowMissing: true });
  requireRecoveryDirectory(expectedArtifactsDir, { allowMissing: true });
  requireRecoveryDirectory(expectedProjectDir, { allowMissing: true });

  const stagingStat = lstatIfPresent(stagingDir);
  const artifactsStat = lstatIfPresent(expectedArtifactsDir);
  const manifestDir = artifactsStat ? expectedArtifactsDir : stagingStat ? stagingDir : null;
  if (manifestDir) {
    requireRecoveryRegularFile(path.join(manifestDir, "manifest.json"), { allowMissing: true });
    const tempStat = lstatIfPresent(path.join(manifestDir, RECOVERY_MANIFEST_TEMP_NAME));
    if (tempStat && (!tempStat.isFile() || tempStat.isSymbolicLink())) {
      throw new RecoveryError("recovery manifest temporary path is unsafe");
    }
    if (stagingStat && tempStat) {
      throw new RecoveryError("recovery staging tree contains a reserved manifest temporary file");
    }
  }

  const contextDir = artifactsStat ? expectedArtifactsDir : stagingStat ? stagingDir : null;
  if (contextDir) {
    const contextFile = path.join(contextDir, CONTEXT_FILE);
    const contextStat = lstatIfPresent(contextFile);
    if (artifactsStat && contextStat) {
      throw new RecoveryError("published recovery artifacts still contain the private context file");
    }
    if (contextStat && (!contextStat.isFile() || contextStat.isSymbolicLink())) {
      throw new RecoveryError("recovery context path is unsafe");
    }
  }

  return {
    artifactsBase,
    stagingDir,
    projectSource: path.join(stagingDir, "project"),
    artifactsDir: expectedArtifactsDir,
    projectDir: expectedProjectDir,
  };
}

export function validateRecoveryTransaction(journal, { jobId, base = process.cwd() } = {}) {
  if (!isSafeArtifactSegment(jobId)) {
    throw new RecoveryError("recovery transaction job id is unsafe");
  }
  if (
    !journal ||
    typeof journal !== "object" ||
    Array.isArray(journal) ||
    journal.formatVersion !== RECOVERY_TRANSACTION_FORMAT_VERSION ||
    journal.jobId !== jobId
  ) {
    throw new RecoveryError("recovery transaction descriptor is malformed");
  }
  const orgId = journal.orgId == null ? null : journal.orgId;
  if (orgId !== null && (typeof orgId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId))) {
    throw new RecoveryError("recovery transaction organization id is unsafe");
  }
  if (
    typeof journal.stagingDir !== "string" ||
    typeof journal.artifactsDir !== "string" ||
    typeof journal.projectDir !== "string"
  ) {
    throw new RecoveryError("recovery transaction paths are malformed");
  }
  if (!validateRecoveryOwner(journal.owner, orgId)) {
    throw new RecoveryError("recovery transaction owner is malformed");
  }
  if (typeof journal.projectRestored !== "boolean") {
    throw new RecoveryError("recovery transaction project state is malformed");
  }
  if (!validateRecoveryShellDescriptor(journal.shell, { ...journal, orgId }, { initial: true })) {
    throw new RecoveryError("recovery transaction shell is inconsistent with its owner or paths");
  }
  if (!validateRecoveryLifecyclePatch(journal.lifecyclePatch, { ...journal, orgId })) {
    throw new RecoveryError("recovery transaction lifecycle patch is malformed");
  }
  return {
    ...journal,
    orgId,
    ...validateRecoveryTransactionPaths({ ...journal, orgId }, base),
  };
}

export function loadRecoveryTransaction(jobId, base = process.cwd()) {
  if (!isSafeArtifactSegment(jobId)) {
    throw new RecoveryError("recovery transaction job id is unsafe");
  }
  let directory;
  try { directory = ensureRecoveryDirectory(base); }
  catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  const file = path.join(directory, `${jobId}.txn`);
  const stat = lstatIfPresent(file);
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new RecoveryError("recovery transaction file is not a regular file");
  }
  if (stat.size > DEFAULT_RECOVERY_TRANSACTION_LIMIT_BYTES) {
    throw new RecoveryError("recovery transaction exceeds the registry size limit");
  }
  let journal;
  try { journal = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { throw new RecoveryError("recovery transaction JSON is malformed"); }
  return validateRecoveryTransaction(journal, { jobId, base });
}

export async function withRecoveryImportLock(jobId, operation) {
  if (!isSafeArtifactSegment(jobId)) {
    throw new RecoveryError("recovery transaction job id is unsafe");
  }
  if (typeof operation !== "function") throw new TypeError("recovery lock operation must be a function");
  return withTransaction(async (client) => {
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [`recovery-import:${jobId}`],
    );
    return operation(client);
  });
}

async function reapRecoveryJournalTemps(base = process.cwd(), limit = 32) {
  const boundedLimit = Number.isSafeInteger(limit) ? Math.max(0, Math.min(32, limit)) : 32;
  if (boundedLimit === 0) return 0;

  let directory;
  let names;
  try {
    directory = ensureRecoveryDirectory(base);
    names = fs.readdirSync(directory);
  } catch {
    return 0;
  }

  const candidates = names
    .filter((name) => name.endsWith(".txn.tmp") && isSafeArtifactSegment(name.slice(0, -8)))
    .filter((name) => {
      try {
        const stat = lstatIfPresent(path.join(directory, name));
        return stat?.isFile() && !stat.isSymbolicLink();
      } catch {
        return false;
      }
    })
    .sort()
    .slice(0, boundedLimit);
  let removed = 0;
  for (const name of candidates) {
    const jobId = name.slice(0, -8);
    try {
      const didRemove = await withTransaction(async (client) => {
        const lock = await client.query(
          "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked",
          [`recovery-import:${jobId}`],
        );
        if (!lock.rows[0]?.locked) return false;

        // Recheck the registry and all commit markers while holding the same
        // per-job lock used by import publication and reconciliation.
        if (ensureRecoveryDirectory(base) !== directory) return false;
        const transaction = recoveryTransactionPath(jobId, base);
        const shell = recoveryShellPath(jobId, base);
        if (lstatIfPresent(transaction) || lstatIfPresent(shell)) return false;

        const temporary = path.join(directory, name);
        const stat = lstatIfPresent(temporary);
        if (!stat || !stat.isFile() || stat.isSymbolicLink()) return false;
        fs.unlinkSync(temporary);
        return true;
      });
      if (didRemove) removed++;
    } catch {
      // Reaping is best-effort hygiene. A database or filesystem error leaves
      // the temp untouched and does not block authenticated reads or imports.
    }
  }
  return removed;
}

export function publishRecoveryTransaction(journal, base = process.cwd()) {
  const validated = validateRecoveryTransaction(journal, { jobId: journal?.jobId, base });
  const directory = ensureRecoveryDirectory(base, { create: true });
  const target = path.join(directory, `${validated.jobId}.txn`);
  const temporary = `${target}.tmp`;
  if (lstatIfPresent(target) || lstatIfPresent(temporary)) {
    throw new RecoveryError("recovery transaction or its temporary file already exists", { status: 409 });
  }
  atomicWriteRecoveryJson(target, journal, {
    exclusive: true,
    temporaryPath: temporary,
    failpointAfterCreate: "journal-temp-created",
  });
  return validated;
}

function readCommittedRecoveryShell(jobId, base) {
  const file = recoveryShellPath(jobId, base);
  const stat = lstatIfPresent(file);
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new RecoveryError("committed recovery shell is not a regular file");
  }
  let shell;
  try { shell = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { throw new RecoveryError("committed recovery shell JSON is malformed"); }
  return shell;
}

function removeRecoveryTransaction(jobId, base) {
  const file = recoveryTransactionPath(jobId, base);
  const stat = lstatIfPresent(file);
  if (!stat) return;
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new RecoveryError("recovery transaction file changed to an unsafe type");
  }
  fs.unlinkSync(file);
}

export function writeRecoveryManifestAtomically(
  artifactsBase,
  artifactsDir,
  manifest,
  { failpointAfterWrite = null } = {},
) {
  assertArtifactDirectoryPath(artifactsBase, artifactsDir);
  const target = path.join(artifactsDir, "manifest.json");
  const temporary = path.join(artifactsDir, RECOVERY_MANIFEST_TEMP_NAME);
  requireRecoveryRegularFile(target, { allowMissing: true });
  const tempStat = lstatIfPresent(temporary);
  if (tempStat) throw new RecoveryError("recovery manifest temporary file already exists");

  let fd = null;
  let temporaryCreated = false;
  try {
    fd = fs.openSync(temporary, "wx", 0o600);
    temporaryCreated = true;
    fs.writeFileSync(fd, JSON.stringify(manifest, null, 2));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    if (failpointAfterWrite) recoveryTestFailpoint(failpointAfterWrite);
    fs.renameSync(temporary, target);
  } catch (error) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    if (temporaryCreated) {
      try { fs.rmSync(temporary, { force: true }); } catch {}
    }
    throw error;
  }
}

function removeRecoveryManifestTemp(artifactsDir) {
  const temporary = path.join(artifactsDir, RECOVERY_MANIFEST_TEMP_NAME);
  const stat = lstatIfPresent(temporary);
  if (!stat) return;
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new RecoveryError("recovery manifest temporary file is unsafe");
  }
  fs.unlinkSync(temporary);
}

function readRecoveryManifest(artifactsDir) {
  const file = path.join(artifactsDir, "manifest.json");
  requireRecoveryRegularFile(file, { allowMissing: true });
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

export async function reconcileRecoveryImportLocked(jobId, base = process.cwd()) {
  const journal = loadRecoveryTransaction(jobId, base);
  if (!journal) return null;

  const existingShell = readCommittedRecoveryShell(jobId, base);
  if (existingShell) {
    if (!validateRecoveryShellDescriptor(existingShell, journal)) {
      throw new RecoveryError("committed recovery shell conflicts with its transaction");
    }
    removeRecoveryTransaction(jobId, base);
    return existingShell;
  }

  const paths = validateRecoveryTransactionPaths(journal, base);
  const artifactSource = lstatIfPresent(paths.stagingDir);
  const artifactDestination = lstatIfPresent(paths.artifactsDir);
  if (Boolean(artifactSource) === Boolean(artifactDestination)) {
    throw new RecoveryError("recovery artifact promotion state is ambiguous");
  }

  const projectSource = lstatIfPresent(paths.projectSource);
  const projectDestination = lstatIfPresent(paths.projectDir);
  if (journal.projectRestored) {
    if (Boolean(projectSource) === Boolean(projectDestination)) {
      throw new RecoveryError("recovery project promotion state is ambiguous");
    }
  } else if (projectSource || projectDestination) {
    throw new RecoveryError("unexpected project directory in a reconstruction-pending recovery");
  }

  const sourceManifestTemp = path.join(paths.stagingDir, RECOVERY_MANIFEST_TEMP_NAME);
  if (artifactSource && lstatIfPresent(sourceManifestTemp)) {
    throw new RecoveryError("recovery staging tree contains a reserved manifest temporary file");
  }
  const finalManifestTemp = path.join(paths.artifactsDir, RECOVERY_MANIFEST_TEMP_NAME);
  const existingManifestTemp = lstatIfPresent(finalManifestTemp);
  if (existingManifestTemp && (!existingManifestTemp.isFile() || existingManifestTemp.isSymbolicLink())) {
    throw new RecoveryError("recovery manifest temporary file is unsafe");
  }

  // All source/destination and file-type checks finish before the first rename
  // or deletion, so an ambiguous state cannot partially advance.
  if (existingManifestTemp) removeRecoveryManifestTemp(paths.artifactsDir);
  fs.mkdirSync(path.dirname(paths.artifactsDir), { recursive: true, mode: 0o700 });
  assertArtifactDirectoryPath(paths.artifactsBase, path.dirname(paths.artifactsDir));

  if (journal.projectRestored && projectSource) {
    fs.renameSync(paths.projectSource, paths.projectDir);
    recoveryTestFailpoint("project-promoted");
  }
  if (artifactSource) {
    const contextFile = path.join(paths.stagingDir, CONTEXT_FILE);
    const contextStat = lstatIfPresent(contextFile);
    if (contextStat) {
      if (!contextStat.isFile() || contextStat.isSymbolicLink()) {
        throw new RecoveryError("recovery context path changed to an unsafe type");
      }
      fs.unlinkSync(contextFile);
    }
    fs.renameSync(paths.stagingDir, paths.artifactsDir);
    recoveryTestFailpoint("artifact-promoted");
  }

  let manifest = readRecoveryManifest(paths.artifactsDir);
  if (manifest.jobId !== jobId) {
    manifest.jobId = jobId;
    writeRecoveryManifestAtomically(paths.artifactsBase, paths.artifactsDir, manifest);
  }
  recoveryTestFailpoint("manifest-written");
  manifest = readRecoveryManifest(paths.artifactsDir);
  const currentLifecycle = manifest.lifecycle &&
    typeof manifest.lifecycle === "object" &&
    !Array.isArray(manifest.lifecycle)
    ? manifest.lifecycle
    : {};
  manifest.lifecycle = { ...currentLifecycle, ...journal.lifecyclePatch };
  writeRecoveryManifestAtomically(paths.artifactsBase, paths.artifactsDir, manifest, {
    failpointAfterWrite: "lifecycle-temp-written",
  });
  recoveryTestFailpoint("lifecycle-written");

  const shellPath = recoveryShellPath(jobId, base);
  if (lstatIfPresent(shellPath)) {
    const racedShell = readCommittedRecoveryShell(jobId, base);
    if (!racedShell || !validateRecoveryShellDescriptor(racedShell, journal)) {
      throw new RecoveryError("recovery shell appeared with conflicting contents");
    }
    removeRecoveryTransaction(jobId, base);
    return racedShell;
  }
  saveRecoveryShell(journal.shell, base);
  recoveryTestFailpoint("shell-installed");
  removeRecoveryTransaction(jobId, base);
  recoveryTestFailpoint("journal-removed");
  removeDirectoryIfEmpty(path.join(paths.artifactsBase, RECOVERY_STAGING_DIRNAME));
  return journal.shell;
}

// ids are generated here (never taken from the imported context — a context
// must not be able to squat an existing job id)
function makeRecoveryJobId() {
  return `rec-${Date.now().toString(36)}-${crypto.randomBytes(12).toString("hex")}`;
}

function safeOrgId(orgId) {
  const s = String(orgId || "");
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(s)) throw new RecoveryError("orgId must match [A-Za-z0-9_-]{1,64}", { status: 400 });
  return s;
}

function removeDirectoryIfEmpty(dir) {
  if (!dir) return;
  try {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch { /* absent, non-empty, or raced with another import */ }
}

// ---------- access control (mirrors exploration-runner.identityCanAccessJob) ----------

// admin → yes; anonymous → no; personal shell → owner only; org shell → current
// member of the owning org (membership re-checked live). Never throws.
export async function canAccessShell(shell, identity) {
  try {
    if (!shell) return false;
    if (!identity?.userId) return false;
    if (identity.role === "admin") return true;
    const owner = shell.owner || null;
    if (!owner) return false; // recovery shells are always owned — fail closed
    if (owner.orgId) {
      const { getOrgMember } = await import("../database/tenant-repository.js");
      const member = await getOrgMember(owner.orgId, identity.userId);
      return !!member;
    }
    return owner.userId === identity.userId;
  } catch {
    return false;
  }
}

function recoveryNotFoundError() {
  return new RecoveryError("recovery shell not found", { status: 404 });
}

async function reconcileAuthorizedRecoveryImport(jobId, identity, base = process.cwd()) {
  if (!isSafeArtifactSegment(jobId)) throw recoveryNotFoundError();

  let journal;
  try {
    journal = loadRecoveryTransaction(jobId, base);
  } catch {
    // A malformed or redirected journal is deliberately indistinguishable
    // from a missing job at the authenticated route boundary.
    throw recoveryNotFoundError();
  }
  const shell = loadRecoveryShell(jobId, base);
  if (shell && journal && !validateRecoveryShellDescriptor(shell, journal)) {
    throw recoveryNotFoundError();
  }
  const authorizationShell = shell || journal?.shell || null;
  if (!authorizationShell || !(await canAccessShell(authorizationShell, identity))) {
    throw recoveryNotFoundError();
  }
  if (!journal) return shell;

  const journalSnapshot = JSON.stringify(journal);
  const committed = await withRecoveryImportLock(jobId, () => {
    let currentJournal;
    try {
      currentJournal = loadRecoveryTransaction(jobId, base);
    } catch {
      throw recoveryNotFoundError();
    }
    let currentShell;
    try {
      currentShell = readCommittedRecoveryShell(jobId, base);
    } catch {
      throw recoveryNotFoundError();
    }
    if (!currentJournal) {
      if (!currentShell || !validateRecoveryShellDescriptor(currentShell, journal)) {
        throw recoveryNotFoundError();
      }
      return currentShell;
    }
    if (JSON.stringify(currentJournal) !== journalSnapshot) {
      throw recoveryNotFoundError();
    }
    return reconcileRecoveryImportLocked(jobId, base);
  });
  if (!committed || !validateRecoveryShellDescriptor(committed, journal)) {
    throw recoveryNotFoundError();
  }
  return committed;
}

function publicShell(shell) {
  const { context, ...rest } = shell;
  return {
    ...rest,
    sourceTask: shell.sourceTask || null,
    partialState: context?.partialState || null,
    resumePlan: shell.resumePlan || context?.resumePlan || null,
    evidenceCount: context?.evidence?.pointers?.length ?? 0,
  };
}

// orgId of a shell (owner.orgId first, fallback to the flat field)
function orgIdOf(shell) {
  return shell?.owner?.orgId || shell?.orgId || null;
}

// ---------- import ----------

// Import one exported package. Fails closed: structural problems, a modified
// context, or any evidence hash mismatch abort BEFORE anything is materialized.
export async function importRecoveryPackage({
  zipPath,
  base = process.cwd(),
  orgId = null,
  owner = null,
  clock = null,
  maxArchiveBytes = DEFAULT_RECOVERY_UPLOAD_LIMIT_BYTES,
  maxExpandedBytes = DEFAULT_RECOVERY_EXPANDED_LIMIT_BYTES,
  maxEntries = DEFAULT_RECOVERY_ARCHIVE_ENTRY_LIMIT,
  maxContextBytes = DEFAULT_RECOVERY_CONTEXT_LIMIT_BYTES,
} = {}) {
  const nowMs = normClock(clock);
  if (!owner?.userId) throw new RecoveryError("recovery import requires an owner identity", { status: 401 });
  if (orgId != null) orgId = safeOrgId(orgId);
  await reapRecoveryJournalTemps(base);

  const artifactsBase = path.resolve(base, "artifacts");
  const stagingRoot = path.join(artifactsBase, RECOVERY_STAGING_DIRNAME);
  let tmp = null;
  let artifactsBaseCreated = false;
  let artifactsRoot = null;
  let artifactsRootCreated = false;
  let artifactsDir = null;
  let projectDir = null;
  let jobId = null;
  let journalPublished = false;
  let committedShell = null;
  let context = null;
  let evidence = null;
  try {
    artifactsBaseCreated = !fs.existsSync(artifactsBase);
    fs.mkdirSync(artifactsBase, { recursive: true, mode: 0o700 });
    assertArtifactDirectoryPath(artifactsBase, artifactsBase);
    fs.mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
    assertArtifactDirectoryPath(artifactsBase, stagingRoot);
    tmp = fs.mkdtempSync(path.join(stagingRoot, "import-"));
    await extractZip(zipPath, tmp, { maxArchiveBytes, maxExpandedBytes, maxEntries, maxContextBytes });
    const ctxFile = path.join(tmp, CONTEXT_FILE);
    if (!fs.existsSync(ctxFile)) throw new RecoveryError(`package has no ${CONTEXT_FILE} at its root — not a context export`, { status: 400 });
    const contextStats = fs.statSync(ctxFile);
    if (!contextStats.isFile() || contextStats.size > maxContextBytes) {
      throw new RecoveryError(`${CONTEXT_FILE} exceeds the ${maxContextBytes}-byte context limit`, { status: 413 });
    }
    try { context = JSON.parse(fs.readFileSync(ctxFile, "utf8")); } catch (e) {
      throw new RecoveryError(`${CONTEXT_FILE} is not valid JSON: ${String(e.message).slice(0, 120)}`, { status: 400 });
    }
    validateContextStructure(context); // throws ContextValidationError (400)
    const integrity = verifyContextIntegrity(context);
    if (!integrity.ok) throw new RecoveryError(`${CONTEXT_FILE} rejected: ${integrity.reason}`, { status: 400 });

    // hash-for-hash validation of every pointer against the extracted tree —
    // ALL failures collected, then one rejection; nothing materialized on failure
    evidence = validateEvidenceHashes(context, (rel) => path.join(tmp, rel));

    // Extract on the artifacts filesystem, then promote with same-filesystem
    // renames. This avoids keeping a second expanded copy during import.
    jobId = makeRecoveryJobId();
    artifactsRoot = orgId ? path.join(artifactsBase, orgId) : artifactsBase;
    artifactsRootCreated = !fs.existsSync(artifactsRoot);
    fs.mkdirSync(artifactsRoot, { recursive: true, mode: 0o700 });
    assertArtifactDirectoryPath(artifactsBase, artifactsRoot);
    artifactsDir = path.join(artifactsRoot, jobId);
    projectDir = artifactsDir + "-project";
    for (const outputPath of [artifactsDir, projectDir, recoveryShellPath(jobId, base)]) {
      try {
        fs.lstatSync(outputPath);
        throw new RecoveryError("generated recovery output path already exists", { status: 409 });
      } catch (error) {
        if (error instanceof RecoveryError) throw error;
        if (error?.code !== "ENOENT") throw error;
      }
    }
    assertArtifactDirectoryPath(artifactsBase, artifactsDir, { allowMissing: true });
    assertArtifactDirectoryPath(artifactsBase, projectDir, { allowMissing: true });

    // Keep all extracted content in the private staging directory until the
    // validated transaction journal has been durably published.
    const projectSrc = path.join(tmp, "project");
    const projectRestored =
      context.partialState?.reconstruction?.completed === true &&
      fs.existsSync(path.join(projectSrc, "index.html"));
    if (!projectRestored) {
      fs.rmSync(projectSrc, { recursive: true, force: true });
    }

    const createdAt = new Date(nowMs).toISOString();
    const ownerScope = { userId: owner.userId, orgId: orgId || null };
    const shell = {
      jobId,
      kind: "recovery-shell",
      status: "recoverable",
      url: context.task?.originalUrl || null,
      owner: ownerScope,
      sourceTask: {
        jobId: context.task?.jobId || null,
        originalUrl: context.task?.originalUrl || null,
        exportedAt: context.exportedAt || null,
        explorationStatus: context.task?.explorationStatus || null,
      },
      artifactsDir,
      projectDir,
      projectRestored,
      orgId: orgId || null,
      resumePlan: buildResumePlan(context.partialState, {
        originalUrl: context.task?.originalUrl || null,
        targetAuthorization: context.task?.targetAuthorization || null,
      }),
      context,
      evidence,
      createdAt,
      history: [{
        at: createdAt,
        event: `imported from export of ${context.task?.jobId || "?"} (${evidence.validated}/${evidence.total} evidence pointers validated)`,
      }],
    };
    const lifecyclePatch = {
      jobId,
      orgId: orgId || null,
      recoveredFrom: context.task?.jobId || null,
      recoveredAt: createdAt,
      lifecycleState: "active",
      retentionClass: "completed",
      pinned: false,
      expiresAt: expiryFor(nowMs, "completed", { clock: nowMs }),
    };
    const journal = {
      formatVersion: RECOVERY_TRANSACTION_FORMAT_VERSION,
      jobId,
      owner: ownerScope,
      orgId: orgId || null,
      shell,
      lifecyclePatch,
      stagingDir: tmp,
      artifactsDir,
      projectDir,
      projectRestored,
    };

    committedShell = await withRecoveryImportLock(jobId, async () => {
      publishRecoveryTransaction(journal, base);
      journalPublished = true;
      recoveryTestFailpoint("journal-published");
      return reconcileRecoveryImportLocked(jobId, base);
    });
    return { jobId, shell: publicShell(committedShell), evidence, context };
  } catch (e) {
    if (journalPublished && jobId) {
      let reconcileError = null;
      try {
        committedShell = await withRecoveryImportLock(jobId, () =>
          reconcileRecoveryImportLocked(jobId, base));
      } catch (error) {
        reconcileError = error;
      }
      if (!committedShell) {
        const existingShell = readCommittedRecoveryShell(jobId, base);
        if (existingShell && validateRecoveryShellDescriptor(existingShell, journal)) {
          committedShell = existingShell;
        }
      }
      if (committedShell) {
        return { jobId, shell: publicShell(committedShell), evidence, context };
      }
      const detail = `recovery import failed: ${String(e?.message || e).slice(0, 220)}; durable recovery journal retained${reconcileError ? ` (${String(reconcileError?.message || reconcileError).slice(0, 180)})` : ""}`;
      throw new RecoveryError(detail, { status: 503 });
    }
    if (e instanceof RecoveryError || e instanceof ContextValidationError) throw e;
    throw new RecoveryError(`recovery import failed: ${String(e?.message || e).slice(0, 300)}`, { status: 500 });
  } finally {
    if (tmp && !journalPublished) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
    if (!journalPublished || committedShell) {
      removeDirectoryIfEmpty(stagingRoot);
      if (artifactsRootCreated) removeDirectoryIfEmpty(artifactsRoot);
      if (artifactsBaseCreated) removeDirectoryIfEmpty(artifactsBase);
    }
  }
}

// ---------- resume ----------

// Re-run the remaining pipeline stages to completion. State is re-derived from
// disk at resume time (the context markers describe the EXPORT, not now).
export async function resumeRecoveryJob({ jobId, identity, base = process.cwd(), clock = null } = {}) {
  const shell = await reconcileAuthorizedRecoveryImport(jobId, identity, base);
  if (["completed", "completed_with_limitations"].includes(shell.status)) {
    throw new RecoveryError(`recovery shell already finished (${shell.status})`, { status: 409 });
  }
  const nowMs = normClock(clock);
  const artifactsDir = shell.artifactsDir;
  const projectDir = shell.projectDir || artifactsDir + "-project";
  const hist = (event) => { shell.history.push({ at: new Date(nowMs + shell.history.length).toISOString(), event }); };

  shell.status = "resuming";
  hist("resume started");
  let ran = [];

  try {
    // ---- stage: exploration (only when the evidence tree has no terminal manifest) ----
    let partial = derivePartialState({ artifactsDir, projectDir });
    if (!partial.exploration.completed) {
      const url = shell.context?.task?.originalUrl || shell.url;
      if (!/^https?:\/\//i.test(String(url || ""))) throw new RecoveryError("cannot resume exploration — no http(s) originalUrl in the exported context", { status: 400 });
      let targetAuthorization;
      try {
        targetAuthorization = assertTargetAuthorization(url, shell.context?.task?.targetAuthorization);
      } catch (error) {
        throw new RecoveryError(`cannot resume exploration — ${String(error?.message || error).slice(0, 180)}`, { status: 400 });
      }
      const guard = await validatePublicUrl(url);
      if (!guard.ok) throw new RecoveryError(`cannot resume exploration — url rejected: ${guard.error}`, { status: 400 });
      // session credentials were shredded at export (spec §10) — resume WITHOUT them
      const { runExplorationJob } = await import("../pipeline/exploration-pipeline.js");
      const manifest = (() => { try { return JSON.parse(fs.readFileSync(path.join(artifactsDir, "manifest.json"), "utf8")); } catch { return null; } })();
      const budgets = manifest?.configuration?.budgets || null;
      shell.status = "exploring";
      hist(`exploration re-run from ${url} (no session credentials — shredded at export)`);
      const artifactsRoot = path.dirname(artifactsDir);
      await runExplorationJob({
        url,
        targetAuthorization,
        artifactsRoot,
        jobId,
        config: { policy: budgets ? { budgets } : undefined, sessionId: "recovery" },
      });
      // the pipeline wrote a FRESH manifest.json (no lifecycle header) — restore
      // the recovery provenance so the org sweep/retention machinery still sees it
      writeLifecycle(artifactsDir, {
        jobId,
        orgId: orgIdOf(shell),
        recoveredFrom: shell.sourceTask?.jobId || null,
        recoveredAt: new Date(nowMs + shell.history.length).toISOString(),
        lifecycleState: "active",
        retentionClass: "completed",
        pinned: false,
        expiresAt: expiryFor(nowMs, "completed", { clock: nowMs }),
      });
      ran.push("exploration");
      partial = derivePartialState({ artifactsDir, projectDir });
      hist(`exploration re-run finished: ${partial.exploration.status}`);
    }

    // ---- stage: reconstruction ----
    if (!partial.reconstruction.completed) {
      const { reconstructFromArtifacts } = await import("../reconstruction/reconstruction-pipeline.js");
      shell.status = "reconstructing";
      hist("reconstruction re-run");
      await reconstructFromArtifacts(artifactsDir, { outDir: projectDir });
      ran.push("reconstruction");
      partial = derivePartialState({ artifactsDir, projectDir });
      hist("reconstruction re-run finished");
    }

    // ---- stage: verification ----
    if (!partial.verification.completed) {
      const { verifyTask } = await import("../reconstruction/verify.js");
      shell.status = "verifying";
      hist("verification re-run");
      const verification = await verifyTask(artifactsDir);
      ran.push("verification");
      hist(`verification re-run ${verification.passed ? "PASSED" : "completed with failures"}`);
    }

    // ---- terminal state ----
    partial = derivePartialState({ artifactsDir, projectDir });
    // resume legitimately changed the tree (reconstruction reports, verification
    // report) — re-pin the G5.4 integrity manifest when one is managed, so the
    // recovered job stays exportable (exportV2Task refuses a drifted tree)
    if (fs.existsSync(path.join(artifactsDir, INTEGRITY_MANIFEST_NAME))) writeIntegrityManifest(artifactsDir);
    shell.status = partial.verification.completed && partial.verification.passed ? "completed" : "completed_with_limitations";
    shell.partialStateAfterResume = partial;
    shell.resumePlan = buildResumePlan(partial, {
      originalUrl: shell.context?.task?.originalUrl || null,
      targetAuthorization: shell.context?.task?.targetAuthorization || null,
    });
    shell.resumeRanStages = ran;
    shell.finishedAt = new Date(nowMs + shell.history.length).toISOString();
    hist(`resume finished: ${shell.status} (stages re-run: ${ran.join(", ") || "none"})`);
    saveRecoveryShell(shell, base);
    return { jobId: shell.jobId, status: shell.status, ranStages: ran, partialState: partial, history: shell.history.slice(-6) };
  } catch (e) {
    shell.status = "error";
    shell.error = String(e?.message || e).slice(0, 300);
    hist(`resume failed: ${shell.error}`);
    saveRecoveryShell(shell, base);
    if (e instanceof RecoveryError) throw e;
    throw new RecoveryError(`resume failed: ${shell.error}`, { status: 500 });
  }
}

// ---------- router (integrator mount line in the header comment) ----------

export function createRecoveryRouter({
  authRequired = defaultAuthRequired,
  tenantScope = null,
  base = process.cwd(),
  maxUploadBytes = DEFAULT_RECOVERY_UPLOAD_LIMIT_BYTES,
  maxExpandedBytes = DEFAULT_RECOVERY_EXPANDED_LIMIT_BYTES,
  maxArchiveEntries = DEFAULT_RECOVERY_ARCHIVE_ENTRY_LIMIT,
  maxContextBytes = DEFAULT_RECOVERY_CONTEXT_LIMIT_BYTES,
  maxConcurrentImports = DEFAULT_RECOVERY_CONCURRENT_IMPORT_LIMIT,
  maxUploadIdleTimeoutMs = DEFAULT_RECOVERY_UPLOAD_IDLE_TIMEOUT_MS,
  maxUploadDurationMs = DEFAULT_RECOVERY_UPLOAD_DURATION_LIMIT_MS,
  uploadTempDir = os.tmpdir(),
} = {}) {
  if (!Number.isSafeInteger(maxUploadBytes) || maxUploadBytes < 1) {
    throw new Error("createRecoveryRouter: maxUploadBytes must be a positive safe integer");
  }
  if (!Number.isSafeInteger(maxExpandedBytes) || maxExpandedBytes < 1) {
    throw new Error("createRecoveryRouter: maxExpandedBytes must be a positive safe integer");
  }
  if (!Number.isSafeInteger(maxArchiveEntries) || maxArchiveEntries < 1) {
    throw new Error("createRecoveryRouter: maxArchiveEntries must be a positive safe integer");
  }
  if (!Number.isSafeInteger(maxContextBytes) || maxContextBytes < 1) {
    throw new Error("createRecoveryRouter: maxContextBytes must be a positive safe integer");
  }
  if (!Number.isSafeInteger(maxConcurrentImports) || maxConcurrentImports < 1) {
    throw new Error("createRecoveryRouter: maxConcurrentImports must be a positive safe integer");
  }
  if (!Number.isSafeInteger(maxUploadIdleTimeoutMs) || maxUploadIdleTimeoutMs < 1 || maxUploadIdleTimeoutMs > MAX_RECOVERY_TIMER_MS) {
    throw new Error(`createRecoveryRouter: maxUploadIdleTimeoutMs must be an integer from 1 to ${MAX_RECOVERY_TIMER_MS}`);
  }
  if (!Number.isSafeInteger(maxUploadDurationMs) || maxUploadDurationMs < 1 || maxUploadDurationMs > MAX_RECOVERY_TIMER_MS) {
    throw new Error(`createRecoveryRouter: maxUploadDurationMs must be an integer from 1 to ${MAX_RECOVERY_TIMER_MS}`);
  }
  let activeImports = 0;
  const router = Router();
  const wrap = (fn) => (req, res) => {
    Promise.resolve(fn(req, res)).catch((e) => {
      const status = e?.status || 500;
      res.status(status).json({ error: String(e?.message || "internal error").slice(0, 300), ...(e?.detail ? { detail: e.detail } : {}) });
    });
  };
  // tenant scope applies only when the caller asks for an org-scoped import;
  // personal scope (orgId absent) is the authenticated user's own workspace.
  // A malformed org id is a CLIENT error (400) with the most precise reason —
  // checked BEFORE the membership verdict, so traversal-shaped ids can never be
  // confused with (or ride on top of) an authorization denial.
  const orgScope = (req, res, next) => {
    const orgId = req.query.orgId ? String(req.query.orgId) : null;
    if (orgId != null) {
      try { safeOrgId(orgId); } catch (e) { return res.status(400).json({ error: e.message }); }
    }
    return tenantScope ? tenantScope(req, res, next) : next();
  };

  const reserveImportSlot = (req, res, next) => {
    if (activeImports >= maxConcurrentImports) {
      return rejectRecoveryUpload(req, res, 429, "recovery import capacity is busy — retry later");
    }
    activeImports++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeImports = Math.max(0, activeImports - 1);
    };
    req.releaseRecoveryImportSlot = release;
    res.once("finish", release);
    next();
  };

  router.post("/import", authRequired, orgScope, reserveImportSlot, recoveryUploadReceiver({
    maxBytes: maxUploadBytes,
    tempDir: uploadTempDir,
    maxIdleMs: maxUploadIdleTimeoutMs,
    maxDurationMs: maxUploadDurationMs,
  }), wrap(async (req, res) => {
    const tmpZip = req.recoveryZipPath;
    try {
      const orgId = req.query.orgId ? String(req.query.orgId) : null;
      const out = await importRecoveryPackage({
        zipPath: tmpZip,
        base,
        orgId,
        owner: { userId: req.userId },
        maxArchiveBytes: maxUploadBytes,
        maxExpandedBytes,
        maxEntries: maxArchiveEntries,
        maxContextBytes,
      });
      res.status(201).json({ ok: true, jobId: out.jobId, status: out.shell.status, sourceTask: out.shell.sourceTask, evidence: out.evidence, projectRestored: out.shell.projectRestored, resumePlan: out.shell.resumePlan, partialState: out.shell.partialState });
    } finally {
      try { fs.rmSync(tmpZip, { force: true }); } catch {}
      req.releaseRecoveryImportSlot?.();
    }
  }));

  router.get("/", authRequired, wrap(async (req, res) => {
    const identity = { userId: req.userId, role: req.userRole };
    await reapRecoveryJournalTemps(base);
    const out = [];
    let directory;
    let names = [];
    try {
      directory = ensureRecoveryDirectory(base);
      names = fs.readdirSync(directory);
    } catch {}
    const jobIds = [...new Set(names.flatMap((name) => {
      const suffix = name.endsWith(".json") ? ".json" : name.endsWith(".txn") ? ".txn" : null;
      if (!suffix) return [];
      const jobId = name.slice(0, -suffix.length);
      if (!isSafeArtifactSegment(jobId)) return [];
      const stat = lstatIfPresent(path.join(directory, name));
      return stat?.isFile() && !stat.isSymbolicLink() ? [jobId] : [];
    }))];
    for (const jobId of jobIds) {
      try {
        const shell = await reconcileAuthorizedRecoveryImport(jobId, identity, base);
        if (shell) out.push(publicShell(shell));
      } catch (error) {
        if (error?.status !== 404) throw error;
      }
    }
    res.json(out);
  }));

  router.get("/:jobId", authRequired, wrap(async (req, res) => {
    const shell = await reconcileAuthorizedRecoveryImport(
      req.params.jobId,
      { userId: req.userId, role: req.userRole },
      base,
    );
    res.json(publicShell(shell));
  }));

  router.post("/:jobId/resume", authRequired, wrap(async (req, res) => {
    const out = await resumeRecoveryJob({ jobId: req.params.jobId, identity: { userId: req.userId, role: req.userRole }, base });
    res.json({ ok: true, ...out });
  }));

  return router;
}
