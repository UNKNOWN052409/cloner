import fs from "node:fs";
import path from "node:path";

export function resolveContainedPath(rootDir, targetPath) {
  if (typeof rootDir !== "string" || !rootDir || typeof targetPath !== "string" || !targetPath) {
    throw new Error("artifact path is invalid");
  }
  const root = path.resolve(rootDir);
  const target = path.resolve(targetPath);
  const relative = path.relative(root, target);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("artifact path is outside the configured root");
  }
  return target;
}

/**
 * Resolve an existing input and reject paths whose real target is not a child
 * of the configured artifact root. Returning the real path prevents a later
 * read from following a replaced symlink.
 */
export function resolveArtifactInputPath(artifactsRoot, file) {
  if (typeof artifactsRoot !== "string" || !artifactsRoot || typeof file !== "string" || !file) {
    throw new Error("artifact input path is invalid");
  }
  const root = fs.realpathSync(artifactsRoot);
  const resolvedFile = fs.realpathSync(file);
  const relative = path.relative(root, resolvedFile);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("session input path is outside the artifacts root");
  }
  return resolvedFile;
}
