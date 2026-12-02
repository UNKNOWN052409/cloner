import fs from "node:fs";
import path from "node:path";
import { isSensitiveName } from "./exporter.js";

const MAX_FILES = 10_000;
const MAX_ENTRIES = 20_000;
const MAX_DIRECTORY_DEPTH = 64;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const SENSITIVE_PREVIEW_NAME = /(^|[-_. ])(?:secrets?|credentials?|password|passwd|vault|private|cookies?|session|token|api[-_]?key)(?:[-_. ]|$)/i;

function isSensitivePreviewName(name) {
  return isSensitiveName(name) ||
    /^\.env(?:\.|$)/i.test(name) ||
    SENSITIVE_PREVIEW_NAME.test(name);
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function copyRegularFile(source, target, sourceRoot, maxFileBytes) {
  const sourceReal = fs.realpathSync(source);
  if (!inside(sourceRoot, sourceReal)) throw new Error("preview source escaped its project root");
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const input = fs.openSync(sourceReal, fs.constants.O_RDONLY | noFollow);
  let output = null;
  try {
    const stat = fs.fstatSync(input);
    if (!stat.isFile() || stat.size > maxFileBytes) throw new Error("preview source file exceeds its per-file limit");
    output = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    const buffer = Buffer.allocUnsafe(128 * 1024);
    let offset = 0;
    while (offset < stat.size) {
      const read = fs.readSync(input, buffer, 0, Math.min(buffer.length, stat.size - offset), offset);
      if (read === 0) break;
      let written = 0;
      while (written < read) written += fs.writeSync(output, buffer, written, read - written);
      offset += read;
    }
    if (offset !== stat.size) throw new Error("preview source changed during copy");
    return stat.size;
  } finally {
    fs.closeSync(input);
    if (output !== null) fs.closeSync(output);
  }
}

export function copyPreviewContent(sourceRoot, sessionId, contentRoot, {
  maxFiles = MAX_FILES,
  maxEntries = MAX_ENTRIES,
  maxDirectoryDepth = MAX_DIRECTORY_DEPTH,
  maxFileBytes = MAX_FILE_BYTES,
  maxTotalBytes = MAX_TOTAL_BYTES,
} = {}) {
  if (typeof sessionId !== "string" || !/^[a-f0-9]{32}$/.test(sessionId)) {
    throw new TypeError("preview session id is invalid");
  }
  const source = fs.realpathSync(path.resolve(sourceRoot));
  const storage = path.resolve(contentRoot);
  fs.mkdirSync(storage, { recursive: true });
  const storageReal = fs.realpathSync(storage);
  const destination = path.join(storageReal, sessionId);
  if (!inside(storageReal, destination)) throw new Error("preview destination escaped its content root");
  fs.mkdirSync(destination, { recursive: false, mode: 0o700 });

  let files = 0;
  let entriesVisited = 0;
  let bytes = 0;
  const walk = (sourceDir, destinationDir, relativeDir = "", depth = 0) => {
    const directory = fs.opendirSync(sourceDir);
    try {
      let entry;
      while ((entry = directory.readSync()) !== null) {
        entriesVisited++;
        if (entriesVisited > maxEntries) throw new Error("preview project contains too many directory entries");
        if (isSensitivePreviewName(entry.name) || ["auth", "auth-sessions", "private", "secrets"].includes(entry.name.toLowerCase())) continue;
        const sourcePath = path.join(sourceDir, entry.name);
        const relative = path.join(relativeDir, entry.name);
        const destinationPath = path.join(destinationDir, entry.name);
        const lstat = fs.lstatSync(sourcePath);
        if (lstat.isSymbolicLink()) continue;
        if (lstat.isDirectory()) {
          if (depth >= maxDirectoryDepth) throw new Error("preview project directory nesting exceeds its limit");
          fs.mkdirSync(destinationPath, { recursive: false, mode: 0o700 });
          walk(sourcePath, destinationPath, relative, depth + 1);
          continue;
        }
        if (!lstat.isFile()) continue;
        files++;
        if (files > maxFiles) throw new Error("preview project contains too many files");
        const size = copyRegularFile(sourcePath, destinationPath, source, maxFileBytes);
        if (size > maxFileBytes) throw new Error("preview source file exceeds its per-file limit");
        bytes += size;
        if (bytes > maxTotalBytes) throw new Error("preview project exceeds its total size limit");
      }
    } finally {
      directory.closeSync();
    }
  };

  try {
    walk(source, destination);
    const entry = path.join(destination, "index.html");
    if (!fs.existsSync(entry) || !fs.statSync(entry).isFile()) {
      throw new Error("preview project has no index.html");
    }
    return { path: destination, files, bytes };
  } catch (error) {
    fs.rmSync(destination, { recursive: true, force: true });
    throw error;
  }
}

export function removePreviewContent(sessionId, contentRoot) {
  if (typeof sessionId !== "string" || !/^[a-f0-9]{32}$/.test(sessionId)) return false;
  const storage = path.resolve(contentRoot);
  let storageReal;
  try { storageReal = fs.realpathSync(storage); } catch { return false; }
  const target = path.resolve(storageReal, sessionId);
  if (!inside(storageReal, target) || target === storageReal) return false;
  if (!fs.existsSync(target)) return false;
  fs.rmSync(target, { recursive: true, force: false });
  return true;
}

export function clearPreviewContent(contentRoot) {
  const storage = path.resolve(contentRoot);
  fs.mkdirSync(storage, { recursive: true });
  const storageReal = fs.realpathSync(storage);
  let removed = 0;
  for (const entry of fs.readdirSync(storageReal, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{32}$/.test(entry.name)) continue;
    const target = path.resolve(storageReal, entry.name);
    if (!inside(storageReal, target)) continue;
    fs.rmSync(target, { recursive: true, force: false });
    removed++;
  }
  return removed;
}
