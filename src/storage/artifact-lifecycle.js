// Artifact storage lifecycle (task 4.0.5): per-tenant artifact roots, retention
// tiers, injectable-clock sweeps with STAGED deletion, usage accounting and the
// credential-shred guarantee — on top of the existing artifact store
// (src/storage/artifact-store.js, unmodified) and the existing export pipeline
// (src/platform/exporter.js, unmodified — hooks documented at the bottom).
//
// Layout model:
//   ORGANIZATION  artifacts/<orgId>/<jobId>/…
//   PERSONAL      artifacts/users/<userId>/<jobId>/…
//   LEGACY        artifacts/<jobId>/…           (kept readable for owned historical jobs)
//
// Safety rules (plan risk note: never delete on age alone):
//   1. Only org-scoped job dirs WITH a valid manifest lifecycle header can be
//      swept, and only when expiresAt <= now (injectable clock) and not pinned.
//   2. Deletion is STAGED: mark manifest `lifecycleState:"staged-delete"` →
//      rename into artifacts/<orgId>/.lifecycle-staging/<job>.<pid>.<ts> →
//      rm. A crash at any point leaves the job recoverable (rename-back is a
//      restore) or already inside staging, where the NEXT sweep finalizes it.
//   3. Orphan detection: job dirs without a readable manifest are REPORTED,
//      never removed unless explicitly allowed — and legacy top-level orphans
//      are never removed at all (could be pre-lifecycle user data).
//   4. Credentials never survive retention: finalizeExport() verifies the ZIP
//      integrity FIRST (fail-closed — on failure nothing is removed) and only
//      then shreds private/ + sensitive-named files, preserving the guarantee
//      from src/platform/exporter.js / src/platform/tasks.js.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createArtifactStore } from "./artifact-store.js";
import { isSensitiveName } from "../platform/exporter.js";
import { query as dbQuery } from "../database/client.js";

export const STAGING_DIRNAME = ".lifecycle-staging";
export const RECOVERY_STAGING_DIRNAME = ".recovery-staging";
const PAIRED_PROJECT_DIRNAME = ".lifecycle-project";
const DAY_MS = 86_400_000;

// ---------- clock (injectable — tests pin time) ----------
// clock may be () => number, a number, or an ISO string.
export function normClock(clock) {
  if (typeof clock === "function") return Math.floor(clock());
  if (typeof clock === "number" && Number.isFinite(clock)) return Math.floor(clock);
  if (typeof clock === "string") {
    const t = Date.parse(clock);
    if (Number.isFinite(t)) return t;
  }
  return Date.now();
}

export function defaultBase() {
  return process.cwd();
}

// ---------- paths ----------
export function isSafeArtifactSegment(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export function isReservedArtifactScope(value) {
  return typeof value === "string" && value.toLowerCase() === "users";
}

function requireSafeArtifactSegment(value, label) {
  if (!isSafeArtifactSegment(value)) throw new Error(`${label} must be a safe path segment`);
  return value;
}

export function artifactPathFor(orgId, jobId, base = defaultBase()) {
  if (!orgId) throw new Error("artifactPathFor: orgId is required for NEW jobs");
  if (!jobId) throw new Error("artifactPathFor: jobId is required");
  return path.join(
    base,
    "artifacts",
    requireSafeArtifactSegment(String(orgId), "orgId"),
    requireSafeArtifactSegment(String(jobId), "jobId"),
  );
}

export function userArtifactPathFor(userId, jobId, base = defaultBase()) {
  if (!userId) throw new Error("userArtifactPathFor: userId is required");
  if (!jobId) throw new Error("userArtifactPathFor: jobId is required");
  return path.join(
    base,
    "artifacts",
    "users",
    requireSafeArtifactSegment(String(userId), "userId"),
    requireSafeArtifactSegment(String(jobId), "jobId"),
  );
}

export function legacyArtifactPath(jobId, base = defaultBase()) {
  if (!jobId) throw new Error("legacyArtifactPath: jobId is required");
  return path.join(base, "artifacts", requireSafeArtifactSegment(String(jobId), "jobId"));
}

// A failed lookup never returns a usable path. An explicit personal legacy
// fallback requires the caller to have verified ownership of the job.
export function resolveArtifactPath(jobId, {
  orgId,
  userId,
  allowLegacyFallback = false,
  base = defaultBase(),
} = {}) {
  const artifactsRoot = path.join(path.resolve(base), "artifacts");
  const noneAt = (candidate) => ({ path: candidate, scope: "none" });
  if (orgId) {
    if (isReservedArtifactScope(orgId)) return noneAt(null);
    const org = artifactPathFor(orgId, jobId, base);
    if (lstatIfPresent(org)) {
      return isSafeExistingArtifactDirectory(artifactsRoot, org)
        ? { path: org, scope: "org" }
        : noneAt(org);
    }
    if (!allowLegacyFallback) return noneAt(org);
  }
  if (!orgId && userId) {
    const user = userArtifactPathFor(userId, jobId, base);
    if (lstatIfPresent(user)) {
      return isSafeExistingArtifactDirectory(artifactsRoot, user)
        ? { path: user, scope: "user" }
        : noneAt(user);
    }
    if (!allowLegacyFallback) return noneAt(user);
  }
  const legacy = legacyArtifactPath(jobId, base);
  return !isReservedArtifactScope(jobId) && isSafeExistingArtifactDirectory(artifactsRoot, legacy)
    ? { path: legacy, scope: "legacy" }
    : noneAt(isReservedArtifactScope(jobId) ? null : orgId
      ? artifactPathFor(orgId, jobId, base)
      : userId ? userArtifactPathFor(userId, jobId, base) : legacy);
}

// Drop-in replacement for exporter.js:18 `v2TaskDir(id)` so org-scoped jobs
// export without touching the read-only exporter — the integrator's one-line
// hook is: `function v2TaskDir(id) { return exportV2Dir(id); }`.
export function exportV2Dir(jobId, { orgId, userId, allowLegacyFallback, base = defaultBase() } = {}) {
  return resolveArtifactPath(jobId, { orgId, userId, allowLegacyFallback, base }).path;
}

// ---------- manifest lifecycle header ----------
export function readManifest(jobDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(jobDir, "manifest.json"), "utf8"));
  } catch {
    return null; // absent or corrupt → treated as an orphan (never swept)
  }
}

export function writeLifecycle(jobDir, patch) {
  const m = readManifest(jobDir) || {};
  m.lifecycle = { ...(m.lifecycle || {}), ...patch };
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(path.join(jobDir, "manifest.json"), JSON.stringify(m, null, 2));
  return m.lifecycle;
}

// ---------- retention tiers ----------
// Per-class defaults (days): temp 1 · failed 7 · everything else follows the
// RETENTION_DAYS env guard (same guard as src/platform/tasks.js sweepExpired:
// garbage/zero/negative → 15). `deleted` projects expire immediately (0d).
export const RETENTION_TIERS = { temp: 1, failed: 7, deleted: 0, completed: null };

export function guardedEnvRetentionDays() {
  const env = Number(process.env.RETENTION_DAYS);
  return Number.isFinite(env) && env > 0 ? env : 15;
}

export function retentionDaysFor(retentionClass, { days } = {}) {
  if (Number.isFinite(days) && days > 0) return days; // explicit call-site override wins
  if (retentionClass === "temp") return RETENTION_TIERS.temp;
  if (retentionClass === "failed") return RETENTION_TIERS.failed;
  if (retentionClass === "deleted") return RETENTION_TIERS.deleted;
  return guardedEnvRetentionDays(); // completed / general
}

export function expiryFor(createdAtMs, retentionClass, { clock = Date.now, days } = {}) {
  const now = normClock(clock);
  const created = Number.isFinite(createdAtMs) ? createdAtMs : now;
  const d = retentionDaysFor(retentionClass, { days });
  return new Date(created + d * DAY_MS).toISOString();
}

// New single-tenant pipeline jobs still use artifacts/<jobId>/ for backward
// compatibility. Mark only those directories created by this helper as
// lifecycle-managed so default sweeps can expire them without opting in to
// deletion of older user-created legacy directories.
export function initializeManagedLegacyArtifactLifecycle(jobDir, {
  jobId = path.basename(jobDir),
  retentionClass = "completed",
  clock = Date.now,
} = {}) {
  const safeJobId = requireSafeArtifactSegment(String(jobId), "jobId");
  if (!Object.hasOwn(RETENTION_TIERS, retentionClass)) {
    throw new Error("initializeManagedLegacyArtifactLifecycle: unknown retention class");
  }
  const now = normClock(clock);
  return writeLifecycle(jobDir, {
    jobId: safeJobId,
    createdAt: new Date(now).toISOString(),
    retentionClass,
    lifecycleState: "active",
    pinned: false,
    expiresAt: expiryFor(now, retentionClass, { clock: now }),
    managedLegacy: true,
  });
}

export function initializeManagedUserArtifactLifecycle(jobDir, {
  jobId = path.basename(jobDir),
  userId,
  retentionClass = "completed",
  clock = Date.now,
} = {}) {
  const safeJobId = requireSafeArtifactSegment(String(jobId), "jobId");
  const safeUserId = requireSafeArtifactSegment(String(userId || ""), "userId");
  if (!Object.hasOwn(RETENTION_TIERS, retentionClass)) {
    throw new Error("initializeManagedUserArtifactLifecycle: unknown retention class");
  }
  const now = normClock(clock);
  return writeLifecycle(jobDir, {
    jobId: safeJobId,
    userId: safeUserId,
    createdAt: new Date(now).toISOString(),
    retentionClass,
    lifecycleState: "active",
    pinned: false,
    expiresAt: expiryFor(now, retentionClass, { clock: now }),
    managedUser: true,
  });
}

// A completed v2 task owns the evidence directory and its sibling project
// directory as one retention unit. Keep the project as a sibling at runtime
// for compatibility with the reconstruction/export pipeline; the sweep moves
// it inside the evidence staging directory before deleting either tree.
function safeArtifactRelative(root, candidate) {
  const relative = path.relative(root, candidate);
  if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
    throw new Error("artifact path escapes the artifacts root");
  }
  const segments = relative.split(path.sep);
  if (segments.some((segment) => !segment || segment === "." || segment === ".." || segment.includes("\0") || segment.includes(":"))) {
    throw new Error("artifact path contains an unsafe segment");
  }
  return relative.replace(/\\/g, "/");
}

function lstatIfPresent(file) {
  try { return fs.lstatSync(file); }
  catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }
}

function realPathMatchesLexical(file) {
  try {
    const lexical = path.resolve(file);
    const real = path.resolve(fs.realpathSync(file));
    return process.platform === "win32"
      ? lexical.toLowerCase() === real.toLowerCase()
      : lexical === real;
  } catch {
    return false;
  }
}

export function isSafeExistingArtifactDirectory(root, candidate) {
  try {
    assertArtifactDirectoryPath(root, candidate);
    return true;
  } catch {
    return false;
  }
}

export function assertArtifactDirectoryPath(root, candidate, { allowMissing = false } = {}) {
  const segments = path.resolve(root) === path.resolve(candidate)
    ? []
    : safeArtifactRelative(root, candidate).split("/");
  let current = path.resolve(root);
  for (const segment of ["", ...segments]) {
    if (segment) current = path.join(current, segment);
    const stat = lstatIfPresent(current);
    if (!stat && allowMissing) continue;
    if (!stat?.isDirectory() || stat.isSymbolicLink() || !realPathMatchesLexical(current)) {
      throw new Error("artifact path contains a missing or redirected directory");
    }
  }
}

export function resolveArtifactFile(root, relativeFile) {
  if (!root || typeof relativeFile !== "string" || !relativeFile || path.isAbsolute(relativeFile)) return null;
  try {
    const file = path.resolve(root, relativeFile);
    safeArtifactRelative(root, file);
    assertArtifactDirectoryPath(root, path.dirname(file));
    const stat = lstatIfPresent(file);
    if (stat?.isFile() && !stat.isSymbolicLink() && realPathMatchesLexical(file)) return file;
  } catch { /* unreadable or unsafe path */ }
  return null;
}

export function assertArtifactTreeHasNoLinks(root) {
  const rootPath = path.resolve(root);
  assertArtifactDirectoryPath(rootPath, rootPath);
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error("artifact tree contains a symbolic link");
      if (entry.isDirectory()) {
        assertArtifactDirectoryPath(rootPath, target);
        walk(target);
      } else if (entry.isFile()) {
        const stat = fs.lstatSync(target);
        if (!stat.isFile() || stat.isSymbolicLink() || !realPathMatchesLexical(target)) {
          throw new Error("artifact tree contains a redirected file");
        }
      } else {
        throw new Error("artifact tree contains an unsupported filesystem entry");
      }
    }
  };
  walk(rootPath);
  return true;
}

function projectDirForEvidence(jobDir, artifactsRoot) {
  const projectDir = path.resolve(`${jobDir}-project`);
  safeArtifactRelative(artifactsRoot, projectDir);
  if (path.dirname(projectDir) !== path.dirname(path.resolve(jobDir))) {
    throw new Error("project directory is not an evidence sibling");
  }
  return projectDir;
}

function projectPathForMarker(root, marker) {
  if (marker.scope === "org") {
    requireSafeArtifactSegment(String(marker.orgId || ""), "orgId");
    return path.join(root, marker.orgId, `${marker.jobId}-project`);
  }
  if (marker.scope === "user") {
    requireSafeArtifactSegment(String(marker.userId || ""), "userId");
    return path.join(root, "users", marker.userId, `${marker.jobId}-project`);
  }
  return path.join(root, `${marker.jobId}-project`);
}

function stagePairedProject(projectDir, target, artifactsRoot) {
  const stat = lstatIfPresent(projectDir);
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("paired project path is not a real directory");
  }
  assertArtifactDirectoryPath(artifactsRoot, projectDir);
  const pairedTarget = path.join(target, PAIRED_PROJECT_DIRNAME);
  if (lstatIfPresent(pairedTarget)) {
    throw new Error("staging target already contains a paired project directory");
  }
  fs.renameSync(projectDir, pairedTarget);
  return true;
}

// Count bundle contents without following links. These logical bundle rows are
// intentionally the two user-visible deliverables (evidence + generated
// project), not one database row per internal file.
export function collectV2ArtifactBundles({
  artifactsDir,
  artifactsRoot = path.join(defaultBase(), "artifacts"),
  jobId,
  status = "completed",
  maxFiles = 100_000,
  maxBytes = 10 * 1024 * 1024 * 1024,
} = {}) {
  if (!isSafeArtifactSegment(String(jobId || ""))) {
    throw new Error("collectV2ArtifactBundles: jobId must be a safe path segment");
  }
  if (!artifactsDir) throw new Error("collectV2ArtifactBundles: artifactsDir is required");
  const root = path.resolve(artifactsRoot);
  const evidenceDir = path.resolve(artifactsDir);
  safeArtifactRelative(root, evidenceDir);
  assertArtifactDirectoryPath(root, evidenceDir);
  if (path.basename(evidenceDir) !== jobId) {
    throw new Error("evidence directory does not match jobId");
  }

  const manifest = readManifest(evidenceDir);
  const lifecycle = manifest?.lifecycle;
  const relativeSegments = path.relative(root, evidenceDir).split(path.sep);
  const managedLegacy =
    lifecycle?.managedLegacy === true &&
    (lifecycle.orgId === undefined || lifecycle.orgId === null) &&
    lifecycle.managedUser !== true &&
    relativeSegments.length === 1 &&
    relativeSegments[0] === jobId;
  const managedUser =
    lifecycle?.managedUser === true &&
    lifecycle?.managedLegacy !== true &&
    lifecycle?.orgId == null &&
    isSafeArtifactSegment(lifecycle?.userId) &&
    relativeSegments.length === 3 &&
    relativeSegments[0] === "users" &&
    relativeSegments[1] === lifecycle.userId &&
    relativeSegments[2] === jobId;
  const orgScoped =
    lifecycle?.managedLegacy !== true &&
    lifecycle?.managedUser !== true &&
    isSafeArtifactSegment(String(lifecycle?.orgId || "")) &&
    relativeSegments.length === 2 &&
    relativeSegments[0] === lifecycle.orgId &&
    relativeSegments[1] === jobId;
  if (!lifecycle || lifecycle.jobId !== jobId || (!managedLegacy && !managedUser && !orgScoped)) {
    throw new Error("evidence directory has no matching managed or organization lifecycle manifest");
  }
  if (
    lifecycle.lifecycleState !== "active" ||
    !Object.hasOwn(RETENTION_TIERS, lifecycle.retentionClass) ||
    !Number.isFinite(Date.parse(lifecycle.expiresAt)) ||
    typeof lifecycle.pinned !== "boolean"
  ) {
    throw new Error("evidence directory has invalid lifecycle metadata");
  }
  const manifestStat = fs.lstatSync(path.join(evidenceDir, "manifest.json"));
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) {
    throw new Error("manifest.json is not a regular file");
  }

  const countTree = (dir) => {
    let files = 0;
    let bytes = 0;
    const walk = (current) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        if (entry.name === PAIRED_PROJECT_DIRNAME) {
          throw new Error("bundle contains a reserved lifecycle path");
        }
        const file = path.join(current, entry.name);
        if (entry.isSymbolicLink()) throw new Error("bundle contains a symbolic link");
        if (entry.isDirectory()) {
          walk(file);
        } else if (entry.isFile()) {
          const fileStat = fs.lstatSync(file);
          if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
            throw new Error("bundle file changed to an unsupported filesystem entry");
          }
          const size = fileStat.size;
          files += 1;
          bytes += size;
          if (files > maxFiles || bytes > maxBytes) {
            throw new Error("bundle exceeds inventory limits");
          }
        } else {
          throw new Error("bundle contains an unsupported filesystem entry");
        }
      }
    };
    walk(dir);
    return { files, bytes };
  };

  const makeBundle = (dir, artifactType, stage) => {
    const relative = safeArtifactRelative(root, dir);
    const { files, bytes } = countTree(dir);
    return {
      stage,
      artifactType,
      storageKey: relative,
      path: relative,
      sizeBytes: bytes,
      checksum: null,
      retentionClass: lifecycle.retentionClass || "completed",
      expiresAt: lifecycle.expiresAt || null,
      pinned: lifecycle.pinned === true,
      fileCount: files,
    };
  };

  const bundles = [makeBundle(evidenceDir, "evidence-bundle", "exploration")];
  const projectDir = projectDirForEvidence(evidenceDir, root);
  const projectStat = lstatIfPresent(projectDir);
  if (projectStat) {
    if (!projectStat.isDirectory() || projectStat.isSymbolicLink()) {
      throw new Error("project directory is not a real directory");
    }
    assertArtifactDirectoryPath(root, projectDir);
    bundles.push(makeBundle(projectDir, "project-bundle", "reconstruction"));
  }
  return bundles;
}

export function setV2RetentionForStatus(jobDir, status, { clock = Date.now } = {}) {
  const retentionClass = status === "error" ? "failed" : status === "deleted" ? "deleted" : null;
  if (!retentionClass) return readManifest(jobDir)?.lifecycle || null;
  const resolvedJobDir = path.resolve(jobDir);
  const parentDir = path.dirname(resolvedJobDir);
  const grandparentDir = path.dirname(parentDir);
  const greatGrandparentDir = path.dirname(grandparentDir);
  const baseName = (value) => path.basename(value).toLowerCase();
  const artifactRoot = baseName(parentDir) === "artifacts"
    ? parentDir
    : baseName(grandparentDir) === "artifacts"
      ? grandparentDir
      : baseName(grandparentDir) === "users" && baseName(greatGrandparentDir) === "artifacts"
        ? greatGrandparentDir
        : null;
  if (!artifactRoot) return null;
  try { assertArtifactDirectoryPath(artifactRoot, resolvedJobDir); }
  catch { return null; }
  const manifest = readManifest(jobDir);
  const lifecycle = manifest?.lifecycle;
  const managedLegacy =
    lifecycle?.managedLegacy === true &&
    (lifecycle.orgId === undefined || lifecycle.orgId === null) &&
    lifecycle.managedUser !== true &&
    path.basename(parentDir) === "artifacts" &&
    path.basename(resolvedJobDir) === lifecycle.jobId;
  const userScoped =
    lifecycle?.managedUser === true &&
    lifecycle.managedLegacy !== true &&
    lifecycle.orgId == null &&
    isSafeArtifactSegment(lifecycle?.userId) &&
    path.basename(resolvedJobDir) === lifecycle.jobId &&
    path.basename(parentDir) === lifecycle.userId &&
    path.basename(path.dirname(parentDir)) === "users" &&
    path.basename(path.dirname(path.dirname(parentDir))) === "artifacts";
  const orgScoped =
    lifecycle?.managedLegacy !== true &&
    lifecycle?.managedUser !== true &&
    isSafeArtifactSegment(lifecycle?.orgId) &&
    path.basename(parentDir) === lifecycle.orgId &&
    path.basename(path.dirname(parentDir)) === "artifacts" &&
    path.basename(resolvedJobDir) === lifecycle.jobId;
  if (
    !lifecycle ||
    (!managedLegacy && !userScoped && !orgScoped)
  ) return lifecycle || null;
  const now = normClock(clock);
  return writeLifecycle(jobDir, {
    retentionClass,
    lifecycleState: "active",
    expiresAt: expiryFor(now, retentionClass, { clock: now }),
    ...(status === "deleted" ? { pinned: false, pinReason: null } : {}),
  });
}

// ---------- org-scoped store (wraps createArtifactStore, unmodified) ----------
export function createOrgArtifactStore({ base = defaultBase(), orgId, jobId, retentionClass = "completed", clock = Date.now }) {
  if (!orgId || !jobId) throw new Error("createOrgArtifactStore: orgId and jobId are required");
  const safeOrgId = requireSafeArtifactSegment(String(orgId), "orgId");
  if (isReservedArtifactScope(safeOrgId)) throw new Error("organization artifact scope is reserved");
  const safeJobId = requireSafeArtifactSegment(String(jobId), "jobId");
  if (!Object.hasOwn(RETENTION_TIERS, retentionClass)) {
    throw new Error("createOrgArtifactStore: unknown retention class");
  }
  const now = normClock(clock);
  const root = path.resolve(base, "artifacts");
  assertArtifactDirectoryPath(root, path.join(root, safeOrgId, safeJobId), { allowMissing: true });
  const store = createArtifactStore(path.join(root, safeOrgId), safeJobId);
  const dir = store.dirs.root;
  const lifecycle = writeLifecycle(dir, {
    jobId: safeJobId,
    orgId: safeOrgId,
    createdAt: new Date(now).toISOString(),
    retentionClass,
    lifecycleState: "active",
    pinned: false,
    expiresAt: expiryFor(now, retentionClass, { clock: now }),
    exportSha256: null,
    credentialsShreddedAt: null,
  });
  return {
    ...store,
    dir,
    lifecycle,
    // pin = never swept (plan step 5: protected projects)
    pin(reason = "") {
      return writeLifecycle(dir, { pinned: true, pinReason: String(reason).slice(0, 200) });
    },
    setRetention(cls, { clock: c = clock, days } = {}) {
      const at = normClock(c); // base the new expiry on NOW, not the creation time
      return writeLifecycle(dir, {
        retentionClass: cls,
        expiresAt: expiryFor(at, cls, { clock: at, days }),
      });
    },
  };
}

// New authenticated jobs use their recorded organization or personal scope.
// Anonymous jobs retain the legacy layout.
// `artifactsRoot` is the existing <base>/artifacts directory accepted by the
// exploration pipeline.
export function createArtifactStoreForJob({
  artifactsRoot = path.join(defaultBase(), "artifacts"),
  jobId,
  orgId = null,
  userId = null,
  retentionClass = "completed",
  clock = Date.now,
} = {}) {
  if (orgId) {
    const base = path.dirname(path.resolve(artifactsRoot));
    return createOrgArtifactStore({ base, orgId, jobId, retentionClass, clock });
  }
  if (userId) {
    const safeJobId = requireSafeArtifactSegment(String(jobId || ""), "jobId");
    const safeUserId = requireSafeArtifactSegment(String(userId), "userId");
    const root = path.resolve(artifactsRoot);
    const storeRoot = path.join(root, "users", safeUserId);
    const expectedDir = path.join(storeRoot, safeJobId);
    assertArtifactDirectoryPath(root, expectedDir, { allowMissing: true });
    const store = createArtifactStore(storeRoot, safeJobId);
    return {
      ...store,
      dir: store.dirs.root,
      lifecycle: initializeManagedUserArtifactLifecycle(store.dirs.root, {
        jobId: safeJobId,
        userId: safeUserId,
        retentionClass,
        clock,
      }),
    };
  }
  const safeJobId = requireSafeArtifactSegment(String(jobId || ""), "jobId");
  if (isReservedArtifactScope(safeJobId)) throw new Error("legacy artifact job path is reserved");
  const root = path.resolve(artifactsRoot);
  assertArtifactDirectoryPath(root, path.join(root, safeJobId), { allowMissing: true });
  const store = createArtifactStore(root, safeJobId);
  return {
    ...store,
    dir: store.dirs.root,
    lifecycle: initializeManagedLegacyArtifactLifecycle(store.dirs.root, {
      jobId: safeJobId,
      retentionClass,
      clock,
    }),
  };
}

// ---------- hashing ----------
export function sha256File(file) {
  const h = crypto.createHash("sha256");
  const buf = Buffer.alloc(1024 * 1024);
  let fd;
  try {
    fd = fs.openSync(file, "r");
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
  return h.digest("hex");
}

// ---------- integrity manifest (G5.4: manifest vs disk mismatches) ----------
// The exploration manifest (manifest.json) records WHAT was produced but
// nothing verified the tree afterwards: a modified or missing file exported
// silently (G5.4 hunt — corrupt a page, exportV2Task still ships the ZIP).
// The integrity manifest freezes {relPath → {size, sha256}} for every content
// file at completion time; export (and any other consumer) fails closed when
// the tree no longer matches.
export const INTEGRITY_MANIFEST_NAME = "integrity.json";

// Mutable or derived entries that must never be pinned by the integrity
// manifest: manifest.json carries the lifecycle header (patched by pin /
// setRetention / finalizeExportV2 after completion), export.zip and
// export-staging/ are export byproducts, private/ dies at export time.
function integritySkipEntry(name) {
  return (
    name === "manifest.json" ||
    name === INTEGRITY_MANIFEST_NAME ||
    name === "export.zip" ||
    name === "export-staging" ||
    name === STAGING_DIRNAME ||
    name === "private"
  );
}

export function buildIntegrityManifest(jobDir) {
  const files = {};
  const walk = (d, rel) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (integritySkipEntry(e.name)) continue;
      const p = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else if (e.isFile()) {
        const st = fs.statSync(p);
        files[r] = { size: st.size, sha256: sha256File(p) };
      }
    }
  };
  walk(jobDir, "");
  return { schemaVersion: 1, createdAt: new Date().toISOString(), fileCount: Object.keys(files).length, files };
}

export function writeIntegrityManifest(jobDir) {
  const m = buildIntegrityManifest(jobDir);
  fs.writeFileSync(path.join(jobDir, INTEGRITY_MANIFEST_NAME), JSON.stringify(m, null, 2));
  return m;
}

// Verify the recorded manifest against the disk. missing/modified FAIL CLOSED
// (ok:false) — they mean a recorded file was tampered with or lost. Extra
// files are REPORTED but tolerated (ok stays true): legitimate post-completion
// stages (verification reports, understanding.json, design-tokens.json in the
// server's run flow) legitimately add unrecorded files, and export.zip itself
// is derived. Planted-extra detection for archives is covered strictly by
// backup-artifacts restore. A job dir without an integrity manifest verifies
// trivially (legacy trees).
export function verifyArtifactIntegrity(jobDir, { manifestFile = INTEGRITY_MANIFEST_NAME } = {}) {
  const out = { ok: true, verified: 0, missing: [], modified: [], extra: [], note: null };
  const mfPath = path.join(jobDir, manifestFile);
  if (!fs.existsSync(mfPath)) {
    out.note = "no integrity manifest (legacy job) — verification skipped";
    return out;
  }
  let mf;
  try {
    mf = JSON.parse(fs.readFileSync(mfPath, "utf8"));
  } catch (e) {
    out.ok = false;
    out.note = `integrity manifest unreadable: ${String(e?.message || e)}`;
    return out;
  }
  const listed = mf.files || {};
  for (const [rel, rec] of Object.entries(listed)) {
    const p = path.join(jobDir, ...rel.split("/"));
    if (!fs.existsSync(p)) { out.ok = false; out.missing.push(rel); continue; }
    const st = fs.statSync(p);
    if (!st.isFile() || st.size !== rec.size || sha256File(p) !== rec.sha256) {
      out.ok = false;
      out.modified.push(rel);
      continue;
    }
    out.verified += 1;
  }
  const walk = (d, rel) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (integritySkipEntry(e.name)) continue;
      const p = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else if (e.isFile() && !listed[r]) out.extra.push(r); // reported, not fatal (see header)
    }
  };
  walk(jobDir, "");
  return out;
}

// ---------- usage accounting (consumed by 4.0.4 quotas) ----------
// computeUsage(root) — walks an artifacts tree and returns byte/file totals
// split into organization, personal-user, and historical legacy buckets.
export function computeUsage(root = path.join(defaultBase(), "artifacts")) {
  const usage = {
    root,
    bytes: 0,
    files: 0,
    orgs: {},
    users: {},
    legacy: { bytes: 0, files: 0, jobs: 0 },
    recoveryStaging: { bytes: 0, files: 0 },
  };
  const add = (bucket, n, size) => { bucket.files += n; bucket.bytes += size; };
  let top;
  try { top = fs.readdirSync(root, { withFileTypes: true }); } catch { return usage; }
  const recoveryStagingRoot = path.join(root, RECOVERY_STAGING_DIRNAME);
  try {
    const stat = fs.lstatSync(recoveryStagingRoot);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      const staged = walkUsage(recoveryStagingRoot);
      add(usage.recoveryStaging, staged.files, staged.bytes);
    }
  } catch { /* no recovery imports are currently staged */ }
  for (const t of top) {
    if (!t.isDirectory() || t.name === STAGING_DIRNAME || t.name === RECOVERY_STAGING_DIRNAME) continue;
    const topDir = path.join(root, t.name);
    if (!isReservedArtifactScope(t.name) && fs.existsSync(path.join(topDir, "manifest.json"))) {
      // legacy job dir directly under artifacts/
      const { files, bytes } = walkUsage(topDir);
      add(usage.legacy, files, bytes);
      usage.legacy.jobs += 1;
    } else if (isReservedArtifactScope(t.name)) {
      for (const user of fs.readdirSync(topDir, { withFileTypes: true })) {
        if (!user.isDirectory() || !isSafeArtifactSegment(user.name)) continue;
        const userDir = path.join(topDir, user.name);
        for (const job of fs.readdirSync(userDir, { withFileTypes: true })) {
          if (!job.isDirectory()) continue;
          const jobDir = path.join(userDir, job.name);
          const manifest = readManifest(jobDir);
          const { files, bytes } = walkUsage(jobDir);
          if (
            manifest?.lifecycle?.managedUser === true &&
            manifest.lifecycle.userId === user.name
          ) {
            usage.users[user.name] ??= { bytes: 0, files: 0, jobs: 0 };
            add(usage.users[user.name], files, bytes);
            usage.users[user.name].jobs += 1;
          } else {
            add(usage.legacy, files, bytes);
            usage.legacy.jobs += 1;
          }
        }
      }
    } else {
      // org scope: children are job dirs (or stray orphans → legacy bucket)
      for (const c of fs.readdirSync(topDir, { withFileTypes: true })) {
        if (!c.isDirectory()) continue;
        const jobDir = path.join(topDir, c.name);
        const manifest = readManifest(jobDir);
        const { files, bytes } = walkUsage(jobDir);
        if (manifest?.lifecycle?.orgId) {
          const orgId = String(manifest.lifecycle.orgId);
          usage.orgs[orgId] ??= { bytes: 0, files: 0, jobs: 0 };
          add(usage.orgs[orgId], files, bytes);
          usage.orgs[orgId].jobs += 1;
        } else {
          add(usage.legacy, files, bytes);
        }
      }
    }
  }
  for (const org of Object.values(usage.orgs)) { usage.bytes += org.bytes; usage.files += org.files; }
  for (const user of Object.values(usage.users)) { usage.bytes += user.bytes; usage.files += user.files; }
  usage.bytes += usage.legacy.bytes;
  usage.files += usage.legacy.files;
  usage.bytes += usage.recoveryStaging.bytes;
  usage.files += usage.recoveryStaging.files;
  return usage;
}

function walkUsage(dir) {
  let files = 0, bytes = 0;
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        try { bytes += fs.statSync(p).size; files += 1; } catch {}
      }
    }
  };
  walk(dir);
  return { files, bytes };
}

// ---------- sweep planning (pure — no mutation) ----------
// Classifies every job dir under artifacts/: expired / kept / orphan, plus
// staging leftovers and the untouched-legacy report. Sweeping requires a
// manifest lifecycle header with expiresAt — an age check alone is never enough.
export function planSweep({
  base = defaultBase(),
  clock = Date.now,
  onlyJobId = null,
  onlyOrgId = undefined,
  onlyUserId = undefined,
} = {}) {
  if (onlyJobId !== null && !isSafeArtifactSegment(String(onlyJobId))) {
    throw new Error("planSweep: onlyJobId must be a safe path segment");
  }
  if (onlyOrgId !== undefined && onlyOrgId !== null && !isSafeArtifactSegment(String(onlyOrgId))) {
    throw new Error("planSweep: onlyOrgId must be a safe path segment or null");
  }
  if (onlyUserId !== undefined && onlyUserId !== null && !isSafeArtifactSegment(String(onlyUserId))) {
    throw new Error("planSweep: onlyUserId must be a safe path segment or null");
  }
  const nowMs = normClock(clock);
  const root = path.join(base, "artifacts");
  const plan = {
    now: new Date(nowMs).toISOString(),
    root,
    expired: [],   // { jobId, orgId, userId, dir, scope, expiresAt, reason }
    kept: [],      // { dir, scope, reason }
    orphans: [],   // { dir, scope: "org" | "user" | "legacy", reason } — removable only with orphanPolicy
    stagingLeftovers: [], // { dir } — staged by a previous crashed sweep, finalizable
    stagingQuarantined: [], // { dir, reason } — ambiguous staging content; preserve
    legacyUntouched: [],  // legacy dirs NOT swept under the default policy
  };
  let top;
  try { top = fs.readdirSync(root, { withFileTypes: true }); } catch { return plan; }

  const stageDir = path.join(root, STAGING_DIRNAME);
  let stageStat;
  try { stageStat = fs.lstatSync(stageDir); } catch (e) {
    if (e?.code !== "ENOENT") {
      plan.stagingQuarantined.push({ dir: stageDir, reason: "staging root is unreadable" });
    }
  }
  if (stageStat && (!stageStat.isDirectory() || stageStat.isSymbolicLink())) {
    plan.stagingQuarantined.push({ dir: stageDir, reason: "staging root is not a real directory" });
  } else if (stageStat) {
    let stageEntries;
    try { stageEntries = fs.readdirSync(stageDir, { withFileTypes: true }); } catch {
      plan.stagingQuarantined.push({ dir: stageDir, reason: "staging root cannot be listed" });
      stageEntries = [];
    }
    for (const e of stageEntries) {
      const dir = path.join(stageDir, e.name);
      if (!e.isDirectory() || e.isSymbolicLink()) {
        plan.stagingQuarantined.push({ dir, reason: "staging entry is not a real directory" });
        continue;
      }
      const marker = stagedDeletionMarker(dir, { nowMs, entryName: e.name });
      if (
        marker.ok &&
        (onlyJobId === null || marker.jobId === onlyJobId) &&
        (onlyOrgId === undefined || (marker.orgId || null) === onlyOrgId) &&
        (onlyUserId === undefined || (marker.userId || null) === onlyUserId)
      ) {
        plan.stagingLeftovers.push({ dir, ...marker });
      } else if (!marker.ok) {
        plan.stagingQuarantined.push({ dir, reason: marker.reason });
      }
    }
  }

  for (const t of top) {
    if (!t.isDirectory() || t.name === STAGING_DIRNAME || t.name === RECOVERY_STAGING_DIRNAME) continue;
    const topDir = path.join(root, t.name);
    if (!isReservedArtifactScope(t.name) && fs.existsSync(path.join(topDir, "manifest.json"))) {
      const manifest = readManifest(topDir);
      const scope = manifest?.lifecycle?.managedLegacy === true ? "managed-legacy" : "legacy-manifest";
      classifyJob(topDir, { scope, plan, nowMs, root, onlyJobId, onlyOrgId, onlyUserId });
    } else if (isReservedArtifactScope(t.name)) {
      let users = [];
      try { users = fs.readdirSync(topDir, { withFileTypes: true }); } catch {
        plan.orphans.push({ dir: topDir, scope: "user", reason: "user scope cannot be listed" });
        continue;
      }
      for (const user of users) {
        if (!user.isDirectory() || user.isSymbolicLink()) continue;
        if (!isSafeArtifactSegment(user.name)) {
          plan.orphans.push({ dir: path.join(topDir, user.name), scope: "user", reason: "unsafe user scope directory" });
          continue;
        }
        if (onlyUserId !== undefined && onlyUserId !== null && user.name !== onlyUserId) continue;
        const userDir = path.join(topDir, user.name);
        let jobs = [];
        try { jobs = fs.readdirSync(userDir, { withFileTypes: true }); } catch {
          plan.orphans.push({ dir: userDir, scope: "user", userId: user.name, reason: "user scope cannot be listed" });
          continue;
        }
        let hasJobs = false;
        for (const job of jobs) {
          if (!job.isDirectory() || job.isSymbolicLink()) continue;
          hasJobs = true;
          classifyJob(path.join(userDir, job.name), {
            scope: "user",
            userId: user.name,
            plan,
            nowMs,
            root,
            onlyJobId,
            onlyOrgId,
            onlyUserId,
          });
        }
        if (!hasJobs) plan.orphans.push({ dir: userDir, scope: "user", userId: user.name, reason: "empty user scope directory" });
      }
    } else {
      let hasJobs = false;
      let entries = [];
      try { entries = fs.readdirSync(topDir, { withFileTypes: true }); } catch { continue; }
      for (const c of entries) {
        if (!c.isDirectory()) continue;
        hasJobs = true;
        classifyJob(path.join(topDir, c.name), {
          scope: "org", orgId: t.name, plan, nowMs, root, onlyJobId, onlyOrgId, onlyUserId,
        });
      }
      if (!hasJobs) plan.orphans.push({ dir: topDir, scope: "legacy", reason: "empty or manifest-less top-level dir" });
    }
  }
  return plan;
}

// A staging directory is finalizable only when its manifest proves that this
// exact job was already selected for deletion. The staging directory is flat,
// so its name must retain the job ID and the original pid/timestamp suffix.
// Older manifests without stagedDeleteScope are accepted only when their
// lifecycle fields unambiguously identify the original scope.
function stagedDeletionMarker(dir, { nowMs = Date.now(), entryName = path.basename(dir) } = {}) {
  let parentStat;
  try { parentStat = fs.lstatSync(path.dirname(dir)); } catch {
    return { ok: false, reason: "staging root is missing or unreadable" };
  }
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    return { ok: false, reason: "staging root is not a real directory" };
  }

  let st;
  try { st = fs.lstatSync(dir); } catch {
    return { ok: false, reason: "staging entry is missing or unreadable" };
  }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    return { ok: false, reason: "staging entry is not a real directory" };
  }

  const manifest = readManifest(dir);
  const lc = manifest?.lifecycle;
  if (!lc || typeof lc !== "object" || Array.isArray(lc)) {
    return { ok: false, reason: "missing or unreadable lifecycle marker" };
  }
  if (lc.lifecycleState !== "staged-delete") {
    return { ok: false, reason: "lifecycleState is not staged-delete" };
  }

  const jobId = lc.jobId;
  if (!isSafeArtifactSegment(jobId)) {
    return { ok: false, reason: "lifecycle marker has an unsafe jobId" };
  }
  const suffix = entryName.startsWith(`${jobId}.`) ? entryName.slice(jobId.length + 1) : "";
  if (!/^\d+\.\d+$/.test(suffix)) {
    return { ok: false, reason: "staging directory name does not match jobId and sweep suffix" };
  }

  const stagedDeleteMs = typeof lc.stagedDeleteAt === "string" ? Date.parse(lc.stagedDeleteAt) : NaN;
  if (!Number.isFinite(stagedDeleteMs) || stagedDeleteMs > nowMs) {
    return { ok: false, reason: "stagedDeleteAt is missing, invalid, or in the future" };
  }
  if (lc.expiresAt !== undefined && lc.expiresAt !== null) {
    const expiresMs = typeof lc.expiresAt === "string" ? Date.parse(lc.expiresAt) : NaN;
    if (!Number.isFinite(expiresMs) || expiresMs > stagedDeleteMs) {
      return { ok: false, reason: "expiresAt is invalid or later than stagedDeleteAt" };
    }
  }
  if (lc.pinned === true) {
    return { ok: false, reason: "staged lifecycle marker is pinned" };
  }

  const hasOrgId = lc.orgId !== undefined && lc.orgId !== null;
  const hasUserId = lc.userId !== undefined && lc.userId !== null;
  const scope = Object.hasOwn(lc, "stagedDeleteScope")
    ? lc.stagedDeleteScope
    : hasOrgId ? "org" : hasUserId && lc.managedUser === true ? "user" : lc.managedLegacy === true ? "managed-legacy" : "legacy-manifest";
  if (!["org", "user", "managed-legacy", "legacy-manifest"].includes(scope)) {
    return { ok: false, reason: "staged lifecycle marker has an unknown scope" };
  }
  if (scope === "org") {
    if (!isSafeArtifactSegment(lc.orgId) || lc.managedLegacy === true || lc.managedUser === true || hasUserId) {
      return { ok: false, reason: "org scope does not match lifecycle metadata" };
    }
  } else if (scope === "user") {
    if (!isSafeArtifactSegment(lc.userId) || lc.managedUser !== true || lc.managedLegacy === true || hasOrgId) {
      return { ok: false, reason: "user scope does not match lifecycle metadata" };
    }
  } else if (scope === "managed-legacy") {
    if (lc.managedLegacy !== true || hasOrgId || hasUserId || lc.managedUser === true) {
      return { ok: false, reason: "managed legacy scope does not match lifecycle metadata" };
    }
  } else if (lc.managedLegacy === true || lc.managedUser === true || hasOrgId || hasUserId) {
    return { ok: false, reason: "legacy manifest scope does not match lifecycle metadata" };
  }

  return {
    ok: true,
    jobId,
    orgId: lc.orgId || null,
    userId: lc.userId || null,
    scope,
    stagedDeleteAt: lc.stagedDeleteAt,
  };
}

function classifyJob(jobDir, {
  scope,
  orgId = null,
  userId = null,
  plan,
  nowMs,
  onlyJobId = null,
  onlyOrgId = undefined,
  onlyUserId = undefined,
}) {
  if (onlyJobId !== null && path.basename(jobDir) !== onlyJobId) return;
  if (onlyOrgId !== undefined && (orgId || null) !== onlyOrgId) return;
  if (onlyUserId !== undefined && (userId || null) !== onlyUserId) return;
  if (!isSafeExistingArtifactDirectory(plan.root, jobDir)) {
    plan.orphans.push({ dir: jobDir, scope: "legacy", reason: "artifact directory is redirected" });
    return;
  }
  const manifest = readManifest(jobDir);
  if (!manifest?.lifecycle) {
    plan.orphans.push({
      dir: jobDir,
      scope: scope === "org" ? "org" : "legacy",
      reason: manifest === null ? "no manifest.json (or unreadable)" : "manifest without lifecycle header",
    });
    return;
  }
  const lc = manifest.lifecycle;
  const jobId = lc.jobId || path.basename(jobDir);
  const scopeMatches =
    scope === "org"
      ? lc.managedLegacy !== true && lc.managedUser !== true && lc.orgId === orgId && jobId === path.basename(jobDir)
      : scope === "user"
        ? lc.managedUser === true && lc.managedLegacy !== true && lc.orgId == null &&
          lc.userId === userId && jobId === path.basename(jobDir)
        : scope === "managed-legacy"
          ? lc.managedLegacy === true && lc.managedUser !== true && lc.orgId == null &&
            lc.userId == null && jobId === path.basename(jobDir)
          : lc.managedLegacy !== true && lc.managedUser !== true && lc.orgId == null &&
            lc.userId == null && jobId === path.basename(jobDir);
  if (!scopeMatches) {
    plan.orphans.push({
      dir: jobDir,
      scope: scope === "org" ? "org" : scope === "user" ? "user" : "legacy",
      orgId,
      userId,
      reason: "lifecycle marker does not match its filesystem scope",
    });
    return;
  }
  if (lc.lifecycleState === "staged-delete") {
    // a previous sweep marked it; crash happened after the mark — safe to remove
    plan.expired.push({ jobId, orgId: lc.orgId || orgId, userId: lc.userId || userId, dir: jobDir, scope, expiresAt: lc.expiresAt || null, reason: "lifecycleState=staged-delete (previous sweep interrupted)" });
    return;
  }
  if (lc.pinned === true) {
    plan.kept.push({ dir: jobDir, scope, reason: lc.pinReason ? `pinned (${lc.pinReason})` : "pinned" });
    return;
  }
  if (lc.lifecycleState === "purged") {
    plan.kept.push({ dir: jobDir, scope, reason: "already purged (tombstone)" });
    return;
  }
  const exp = lc.expiresAt ? Date.parse(lc.expiresAt) : NaN;
  if (!Number.isFinite(exp)) {
    plan.kept.push({ dir: jobDir, scope, reason: "no parsable expiresAt" });
    return;
  }
  if (nowMs >= exp) {
    plan.expired.push({ jobId, orgId: lc.orgId || orgId, userId: lc.userId || userId, dir: jobDir, scope, expiresAt: lc.expiresAt, reason: `expired ${lc.expiresAt}` });
  } else {
    plan.kept.push({ dir: jobDir, scope, reason: `expires ${lc.expiresAt}` });
  }
}

// ---------- sweep (staged deletion) ----------
// execute=false → plan only. execute=true → staged removal:
//   mark staged-delete → rename into .lifecycle-staging → rm -rf
// Managed legacy pipeline dirs expire by default when marked managedLegacy.
// allowLegacy: opt-in sweeping of other legacy manifest-bearing dirs.
//              Legacy dirs WITHOUT a manifest are never removed (rule 3).
// orphanPolicy: "skip" (default) | "remove" — "remove" deletes ORG-scoped
//              orphans only (no manifest = no retention data, so removal must
//              be explicit); legacy orphans are never removed.
export function sweep({
  base = defaultBase(),
  clock = Date.now,
  execute = false,
  allowLegacy = false,
  orphanPolicy = "skip",
  onlyJobId = null,
  onlyOrgId = undefined,
  onlyUserId = undefined,
} = {}) {
  const plan = planSweep({ base, clock, onlyJobId, onlyOrgId, onlyUserId });
  if (!execute) return { ...plan, staged: [], executed: [], errors: [] };
  const staged = [], executed = [], errors = [];
  const root = plan.root;
  const stageRoot = path.join(root, STAGING_DIRNAME);

  // 1) finalize leftovers a previous crashed sweep staged (already expired then)
  for (const left of plan.stagingLeftovers) {
    const marker = stagedDeletionMarker(left.dir, { nowMs: normClock(clock) });
    if (!marker.ok) {
      plan.stagingQuarantined.push({ dir: left.dir, reason: marker.reason });
      continue;
    }
    try {
      const pairedTarget = path.join(left.dir, PAIRED_PROJECT_DIRNAME);
      if (!lstatIfPresent(pairedTarget)) {
        const projectSource = projectPathForMarker(root, marker);
        stagePairedProject(projectSource, left.dir, root);
      }
      fs.rmSync(left.dir, { recursive: true, force: true });
      executed.push({
        dir: left.dir,
        jobId: marker.jobId,
        orgId: marker.orgId,
        userId: marker.userId,
        scope: marker.scope,
        stage: "staged-finalized",
      });
    } catch (e) {
      errors.push({ dir: left.dir, error: String(e?.message || e) });
    }
  }

  // 2) stage expired (unmanaged legacy scope only when explicitly allowed)
  for (const job of plan.expired) {
    if (job.scope === "legacy-manifest" && !allowLegacy) continue;
    try {
      const projectDir = projectDirForEvidence(job.dir, root);
      const projectStat = lstatIfPresent(projectDir);
      if (projectStat) {
        if (!projectStat.isDirectory() || projectStat.isSymbolicLink()) {
          throw new Error("paired project path is not a real directory");
        }
        assertArtifactDirectoryPath(root, projectDir);
      }
      if (lstatIfPresent(path.join(job.dir, PAIRED_PROJECT_DIRNAME))) {
        throw new Error("evidence directory contains a reserved lifecycle path");
      }
      fs.mkdirSync(stageRoot, { recursive: true });
      const stageRootStat = fs.lstatSync(stageRoot);
      if (!stageRootStat.isDirectory() || stageRootStat.isSymbolicLink()) {
        throw new Error("lifecycle staging root is not a real directory");
      }
      writeLifecycle(job.dir, {
        lifecycleState: "staged-delete",
        stagedDeleteAt: plan.now,
        stagedDeleteScope: job.scope,
      });
      let stamp = Date.now();
      let target = path.join(stageRoot, `${path.basename(job.dir)}.${process.pid}.${stamp}`);
      while (lstatIfPresent(target)) {
        stamp += 1;
        target = path.join(stageRoot, `${path.basename(job.dir)}.${process.pid}.${stamp}`);
      }
      fs.renameSync(job.dir, target); // atomic-ish stage; crash here = recoverable by rename-back
      try {
        stagePairedProject(projectDir, target, root);
      } catch (error) {
        // If the second rename fails, restore the evidence tree. Its staged
        // marker makes the next sweep retry this exact expiration; if restore
        // fails, the staging marker remains available for crash recovery.
        try { fs.renameSync(target, job.dir); } catch { /* staged marker remains recoverable */ }
        throw error;
      }
      staged.push({ ...job, stagedTo: target });
    } catch (e) {
      errors.push({ dir: job.dir, error: String(e?.message || e) });
    }
  }

  // 3) delete staged
  for (const s of staged) {
    const marker = stagedDeletionMarker(s.stagedTo, { nowMs: normClock(clock) });
    if (!marker.ok) {
      plan.stagingQuarantined.push({ dir: s.stagedTo, reason: marker.reason });
      continue;
    }
    try {
      fs.rmSync(s.stagedTo, { recursive: true, force: true });
      executed.push({
        dir: s.dir,
        jobId: marker.jobId,
        orgId: marker.orgId,
        userId: marker.userId,
        scope: marker.scope,
        stage: "deleted",
      });
    } catch (e) {
      errors.push({ dir: s.stagedTo, error: String(e?.message || e) });
    }
  }

  // 4) orphans — explicit policy, org scope only; legacy orphans never removed
  if (orphanPolicy === "remove") {
    for (const o of plan.orphans) {
      if (o.scope !== "org") continue;
      try {
        fs.rmSync(o.dir, { recursive: true, force: true });
        executed.push({ dir: o.dir, stage: "orphan-removed" });
      } catch (e) {
        errors.push({ dir: o.dir, error: String(e?.message || e) });
      }
    }
  }
  plan.legacyUntouched = plan.legacyUntouched.concat(
    plan.expired.filter((j) => j.scope === "legacy-manifest" && !allowLegacy).map((j) => j.dir),
  );
  return { ...plan, staged, executed, errors };
}

// ---------- credential shred + export integrity (guarantee PRESERVED) ----------
// Post-export shred: removes private/ (same contract as tasks.purgeCredentials)
// AND any sensitive-named entry (same predicate as the export filter,
// exporter.isSensitiveName) at any depth. Returns the removed relative paths.
export function shredJobCredentials(jobDir) {
  const removed = [];
  const rmRf = (p) => { fs.rmSync(p, { recursive: true, force: true }); removed.push(path.relative(jobDir, p).replace(/\\/g, "/")); };
  for (const name of ["private", "auth", "auth-sessions"]) {
    const dir = path.join(jobDir, name);
    if (fs.existsSync(dir)) rmRf(dir);
  }
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (isSensitiveName(e.name)) { rmRf(p); continue; }
        walk(p);
      } else if (isSensitiveName(e.name)) {
        try { fs.rmSync(p, { force: true }); removed.push(path.relative(jobDir, p).replace(/\\/g, "/")); } catch {}
      }
    }
  };
  walk(jobDir);
  return { shredded: removed.length > 0, removed };
}

// Export integrity: a real, non-empty FILE with its sha256 (exporter.js already
// fails hard on zero-byte archives; this re-checks before ANY removal).
export function verifyExportIntegrity(zipPath) {
  if (!fs.existsSync(zipPath)) return { ok: false, reason: "missing" };
  const st = fs.statSync(zipPath);
  if (!st.isFile() || st.size === 0) return { ok: false, reason: "empty or not a file" };
  return { ok: true, size: st.size, sha256: sha256File(zipPath) };
}

// V2 export finalizer (the hook 4.0.5 adds AROUND the unmodified exporter):
//   verify ZIP integrity (fail-closed — throws, nothing removed) → record digest
//   in the manifest → shred credentials → record shred time.
// Call AFTER exporter.exportV2Task(id) returns its { zipPath }.
export function finalizeExportV2({ jobDir, zipPath }) {
  const integrity = verifyExportIntegrity(zipPath);
  if (!integrity.ok) throw new Error(`export integrity check failed (${integrity.reason}) — working files preserved`);
  writeLifecycle(jobDir, { exportSha256: integrity.sha256, exportSize: integrity.size, exportedAt: new Date().toISOString() });
  const shred = shredJobCredentials(jobDir);
  writeLifecycle(jobDir, { credentialsShreddedAt: new Date().toISOString() });
  return { integrity, shred };
}

// ---------- queue-adapter sweep ----------
// Runs the sweep through the clone-queue adapter (src/queues/clone-queue.js).
//   memory backend (default, no Redis): the run closure executes in-process.
//   bullmq backend: run closures are worker-executed; the payload carries the
//   wire contract { kind:"artifact-sweep", root, execute } for a worker-side
//   executor hook (src/workers/clone-worker.js is outside this task's scope).
export function enqueueSweep(queue, opts = {}) {
  const syncDatabase = opts.syncDatabase === true || (
    opts.syncDatabase !== false &&
    (!opts.base || path.resolve(opts.base) === path.resolve(defaultBase()))
  );
  const payload = {
    kind: "artifact-sweep",
    root: opts.base ? String(opts.base) : defaultBase(),
    execute: opts.execute !== false,
    syncDatabase,
  };
  const entry = queue.enqueue({
    payload,
    run: async ({ entry: e, report }) => {
      e.status = "sweeping";
      report("sweeping");
      const result = await sweepWithDatabase({
        base: opts.base,
        clock: opts.clock,
        execute: payload.execute,
        syncDatabase: payload.syncDatabase,
        allowLegacy: opts.allowLegacy === true,
        orphanPolicy: opts.orphanPolicy || "skip",
      });
      const limited = result.errors?.length || result.database?.errors?.length;
      e.status = limited ? "completed_with_limitations" : "completed"; // memory-backend convention: the run owns terminal status
      report("swept", { database: result.database });
      report(e.status);
      return result;
    },
  });
  // the wire contract stays visible on the registry entry (bullmq mode reads it
  // worker-side; the memory backend ignores it and uses the run closure)
  entry.sweepPayload = payload;
  return entry;
}

// ---------- PostgreSQL retention bookkeeping (uses the compose PG) ----------
// DB rows are staged too: markExpired → purged (deleted_at), so a crash never
// deletes rows in one jump. File removal is the filesystem sweep's job, keyed
// on artifacts.path (org-scoped relative path recorded at write time).

export async function dbMarkExpired({
  clock = Date.now,
  client = null,
  taskId = null,
  bundleOnly = false,
} = {}) {
  const run = client ? client.query.bind(client) : dbQuery;
  const now = new Date(normClock(clock)).toISOString();
  const r = await run(
    `UPDATE artifacts SET lifecycle_state = 'expired'
     WHERE pinned = false AND deleted_at IS NULL AND lifecycle_state = 'active'
       AND expires_at IS NOT NULL AND expires_at <= $1
       AND ($2::uuid IS NULL OR task_id = $2::uuid)
       AND ($3::boolean = false OR artifact_type IN ('evidence-bundle', 'project-bundle'))
     RETURNING id, task_id, org_id, path`,
    [now, taskId, bundleOnly],
  );
  return r.rows;
}

export async function dbListExpiredV2Bundles({ client = null, taskId = null } = {}) {
  const run = client ? client.query.bind(client) : dbQuery;
  const r = await run(
    `SELECT id, task_id, org_id, artifact_type, storage_key, path
     FROM artifacts
     WHERE lifecycle_state = 'expired'
       AND artifact_type IN ('evidence-bundle', 'project-bundle')
       AND ($1::uuid IS NULL OR task_id = $1::uuid)
     ORDER BY task_id, storage_key`,
    [taskId],
  );
  return r.rows;
}

export async function dbPurgeExpired({
  clock = Date.now,
  client = null,
  taskId = null,
  artifactIds = null,
} = {}) {
  const run = client ? client.query.bind(client) : dbQuery;
  const now = new Date(normClock(clock)).toISOString();
  const r = await run(
    `UPDATE artifacts SET lifecycle_state = 'purged', deleted_at = $1
     WHERE lifecycle_state = 'expired'
       AND ($2::uuid IS NULL OR task_id = $2::uuid)
       AND ($3::uuid[] IS NULL OR id = ANY($3::uuid[]))
     RETURNING id, task_id, org_id, path`,
    [now, taskId, artifactIds],
  );
  return r.rows;
}

function parseBundleLocation(row) {
  if (
    !row ||
    !["evidence-bundle", "project-bundle"].includes(row.artifact_type) ||
    typeof row.path !== "string" ||
    row.path !== row.storage_key ||
    row.path.includes("\\") ||
    row.path.includes("\0")
  ) return null;
  const segments = row.path.split("/");
  if (segments.some((segment) => !isSafeArtifactSegment(segment))) return null;
  let orgId = null;
  let userId = null;
  let leaf;
  if (segments.length === 1) {
    [leaf] = segments;
  } else if (segments.length === 2) {
    [orgId, leaf] = segments;
  } else if (segments.length === 3 && segments[0] === "users") {
    [, userId, leaf] = segments;
  } else {
    return null;
  }
  if (orgId !== null && (row.org_id || null) !== orgId) return null;
  if (userId !== null && row.org_id != null) return null;
  const isProject = row.artifact_type === "project-bundle";
  if (isProject) {
    if (!leaf.endsWith("-project")) return null;
    leaf = leaf.slice(0, -"-project".length);
  }
  if (!isSafeArtifactSegment(leaf)) return null;
  return { jobId: leaf, orgId, userId };
}

function bundleDirectoriesGone(root, { jobId, orgId, userId }) {
  const evidenceDir = orgId
    ? path.join(root, orgId, jobId)
    : userId
      ? path.join(root, "users", userId, jobId)
      : path.join(root, jobId);
  const projectDir = `${evidenceDir}-project`;
  return !lstatIfPresent(evidenceDir) && !lstatIfPresent(projectDir);
}

function scopeKey({ jobId, orgId, userId }) {
  if (orgId) return `org\0${orgId}\0${jobId}`;
  if (userId) return `user\0${userId}\0${jobId}`;
  return `legacy\0${jobId}`;
}

// Keep PostgreSQL tombstones behind the filesystem manifest sweep. A crash
// after file removal but before tombstoning is recovered by checking that both
// bundle paths are absent on the next run.
export async function sweepWithDatabase(options = {}) {
  const fsResult = sweep(options);
  const database = { markedExpired: 0, purged: 0, errors: [] };
  const customRoot = options.base && path.resolve(options.base) !== path.resolve(defaultBase());
  if (options.execute === false || options.syncDatabase === false || (customRoot && options.syncDatabase !== true)) {
    return { ...fsResult, database };
  }

  try {
    database.markedExpired = (await dbMarkExpired({
      clock: options.clock,
      taskId: options.taskId || null,
      bundleOnly: true,
    })).length;
    const expired = await dbListExpiredV2Bundles({ taskId: options.taskId || null });
    const artifactRoot = path.join(options.base || defaultBase(), "artifacts");
    const completedScopes = new Set(
      fsResult.executed
        .filter((item) => item.jobId && ["org", "user", "managed-legacy", "legacy-manifest"].includes(item.scope))
        .map((item) => scopeKey({
          jobId: item.jobId,
          orgId: item.orgId || null,
          userId: item.userId || null,
        })),
    );
    const eligibleIds = expired
      .filter((row) => {
        const location = parseBundleLocation(row);
        return location && (
          completedScopes.has(scopeKey(location)) ||
          bundleDirectoriesGone(artifactRoot, location)
        );
      })
      .map((row) => row.id);
    if (eligibleIds.length) {
      database.purged = (await dbPurgeExpired({ clock: options.clock, artifactIds: eligibleIds })).length;
    }
  } catch (error) {
    database.errors.push(String(error?.message || error).slice(0, 300));
  }
  return { ...fsResult, database };
}

export async function dbUsageByOrg({ client = null } = {}) {
  const run = client ? client.query.bind(client) : dbQuery;
  const r = await run(
    `SELECT org_id, COUNT(*)::int AS artifacts, COALESCE(SUM(size_bytes), 0)::bigint AS bytes
     FROM artifacts WHERE deleted_at IS NULL GROUP BY org_id ORDER BY org_id NULLS LAST`,
  );
  return r.rows.map((row) => ({
    orgId: row.org_id,
    artifacts: row.artifacts,
    bytes: Number(row.bytes),
  }));
}
