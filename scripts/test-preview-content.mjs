#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { copyPreviewContent } from "../src/platform/preview-content.js";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-preview-content-"));
let checks = 0;
let failures = 0;

function check(name, condition) {
  checks++;
  try {
    assert.equal(condition, true);
    console.log(`PASS  ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL  ${name} — ${String(error.message).split("\n")[0]}`);
  }
}

function sessionId() {
  return randomBytes(16).toString("hex");
}

function makeSource(name) {
  const source = path.join(ROOT, name);
  fs.mkdirSync(source, { recursive: true });
  return source;
}

function expectCopyFailure(source, contentRoot, options, pattern, label) {
  const id = sessionId();
  const destination = path.join(contentRoot, id);
  let message = "";
  try {
    copyPreviewContent(source, id, contentRoot, options);
  } catch (error) {
    message = String(error.message || error);
  }
  check(`${label} is rejected with a bounded explanation`, pattern.test(message));
  check(`${label} rejection removes its partial preview directory`, !fs.existsSync(destination));
}

try {
  const contentRoot = path.join(ROOT, "content");
  const normal = makeSource("normal");
  fs.mkdirSync(path.join(normal, "assets"), { recursive: true });
  fs.mkdirSync(path.join(normal, "private"), { recursive: true });
  fs.writeFileSync(path.join(normal, "index.html"), "<!doctype html><title>safe</title>");
  fs.writeFileSync(path.join(normal, "assets", "site.css"), "body{color:#123}");
  fs.writeFileSync(path.join(normal, "private", "session.json"), "{\"token\":\"sentinel\"}");
  fs.writeFileSync(path.join(normal, ".env.production.js"), "window.secret='sentinel'");
  fs.writeFileSync(path.join(normal, "api-key.js"), "window.secret='sentinel'");

  const id = sessionId();
  const copied = copyPreviewContent(normal, id, contentRoot);
  check("bounded preview copy preserves ordinary nested site files",
    copied.files === 2 &&
    fs.readFileSync(path.join(copied.path, "index.html"), "utf8").includes("<title>safe</title>") &&
    fs.existsSync(path.join(copied.path, "assets", "site.css")));
  check("preview copy excludes private and credential-shaped files",
    !fs.existsSync(path.join(copied.path, "private")) &&
    !fs.existsSync(path.join(copied.path, ".env.production.js")) &&
    !fs.existsSync(path.join(copied.path, "api-key.js")));

  const linkedSource = makeSource("linked-source");
  const outside = makeSource("outside-project");
  fs.writeFileSync(path.join(linkedSource, "index.html"), "<!doctype html><title>linked source</title>");
  fs.writeFileSync(path.join(outside, "outside.css"), "/* outside project sentinel */");
  const linkedDirectory = path.join(linkedSource, "linked-assets");
  let linkCreated = false;
  try {
    fs.symlinkSync(outside, linkedDirectory, process.platform === "win32" ? "junction" : "dir");
    linkCreated = true;
  } catch (error) {
    if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(error?.code)) throw error;
    console.log(`SKIP  preview directory-link containment — ${String(error?.message || error).slice(0, 120)}`);
  }
  if (linkCreated) {
    const linkedId = sessionId();
    const linkedDestination = path.join(contentRoot, linkedId);
    let linkCopy = null;
    let linkCopyError = null;
    try {
      linkCopy = copyPreviewContent(linkedSource, linkedId, contentRoot);
    } catch (error) {
      linkCopyError = error;
    }
    const safeLinkedCopy = linkCopyError
      ? !fs.existsSync(linkedDestination)
      : linkCopy.files === 1 &&
        fs.readFileSync(path.join(linkCopy.path, "index.html"), "utf8").includes("linked source") &&
        !fs.existsSync(path.join(linkCopy.path, "linked-assets", "outside.css"));
    check(
      "preview copy cannot expose files reached through an outside directory link",
      safeLinkedCopy,
      linkCopyError ? String(linkCopyError.message || linkCopyError).slice(0, 120) : `copied files=${linkCopy.files}`,
    );
  }

  const manyEntries = makeSource("many-entries");
  fs.mkdirSync(path.join(manyEntries, "one"));
  fs.mkdirSync(path.join(manyEntries, "two"));
  fs.writeFileSync(path.join(manyEntries, "index.html"), "<title>entry budget</title>");
  expectCopyFailure(manyEntries, contentRoot, { maxEntries: 2 }, /too many directory entries/, "directory-entry budget");

  const deep = makeSource("deep");
  let leaf = deep;
  for (let index = 0; index < 5; index++) {
    leaf = path.join(leaf, `level-${index}`);
    fs.mkdirSync(leaf);
  }
  fs.writeFileSync(path.join(leaf, "index.html"), "<title>depth budget</title>");
  expectCopyFailure(deep, contentRoot, { maxDirectoryDepth: 3 }, /nesting exceeds its limit/, "directory-depth budget");
} catch (error) {
  failures++;
  console.error(`FAIL  preview content harness aborted — ${String(error?.stack || error)}`);
} finally {
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
}

console.log(`\n== preview content limits: ${checks - failures}/${checks} passed ==`);
process.exitCode = failures ? 1 : 0;
