import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const excluded = new Set([".git", "node_modules", "target", "dist", "build", "artifacts", "output", "platform-data", "backups", "exports", "tradovate clone", ".zcode", ".serena", ".gstack"]);
const ruleFile = /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI|CONTEXT)\.md$|(?:^|\/)\.clinerules$|\.(?:md|mdc|rst|adoc)$|(?:^|\/)\.cursorrules$/i;
export function inventoryFiles(root) {
  const files = [];
  function walk(relative = "") {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const file = [relative, entry.name].filter(Boolean).join("/");
      if (entry.isDirectory() && !excluded.has(entry.name)) walk(file);
      else if (entry.isFile() && (ruleFile.test(file) || file.startsWith(".cursor/rules/") || /(?:^|\/)skills?\//i.test(file))) files.push(file);
    }
  }
  walk();
  return files.sort();
}

// A claim is a paragraph, list item, table row or fenced example, with exact line
// provenance. Classification is triage; a prose matcher never proves semantics.
export function claimsOf(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const claims = [];
  let buffer = [], start = 1, fenced = false;
  function flush() {
    const claim = buffer.join("\n").trim();
    if (claim && !/^#{1,6}\s/.test(claim)) claims.push({ startLine: start, endLine: start + buffer.length - 1, text: claim });
    buffer = [];
  }
  lines.forEach((line, index) => {
    if (/^\s*```|^\s*~~~/.test(line)) {
      if (!fenced) { flush(); start = index + 1; buffer.push(line); fenced = true; }
      else { buffer.push(line); fenced = false; flush(); }
      return;
    }
    if (!fenced && (!line.trim() || /^\s*(?:[-*+]\s|\d+[.)]\s|\|)|^#{1,6}\s/.test(line))) flush();
    if (!buffer.length) start = index + 1;
    if (line.trim() || fenced) buffer.push(line);
  });
  flush();
  return claims;
}

const enforceable = [
  [/blueprint.{0,100}(?:before|preced|prior)|before.{0,60}(?:generat|reconstruct)/is, "blueprint-order", "audit/contracts.json:orderedCalls"],
  [/single.{0,25}pipeline|one.{0,25}pipeline|duplicate.{0,30}orchestrat/is, "single-pipeline", "audit/contracts.json:requiredImports,forbiddenPaths"],
  [/engine.{0,100}(?:shell|platform\/)|shell.{0,30}→.{0,20}engine/is, "dependency-boundary", "audit/architecture-exceptions.json"],
  [/cookie.{0,120}(?:Secure|HttpOnly|SameSite)|(?:Secure|HttpOnly|SameSite).{0,120}cookie/is, "session-cookie", "scripts/test-invariant-properties.mjs"],
  [/credential.{0,160}(?:encrypt|plaintext|AAD|rotation)|(?:encrypt|plaintext).{0,100}credential/is, "credential-envelope", "scripts/test-invariant-properties.mjs"],
  [/symlink|path traversal|escape.{0,30}(?:root|directory)/is, "artifact-containment", "scripts/test-invariant-properties.mjs"],
  [/replicat.{0,150}(?:credential|cookie|session)|export.{0,100}(?:cookie|credential)/is, "replica-exclusion", "scripts/test-invariant-properties.mjs"],
  [/scroll.{0,100}(?:budget|timeout)|(?:budget|timeout).{0,100}scroll/is, "scroll-budget", "scripts/test-invariant-properties.mjs"],
  [/CSS.{0,100}(?:inject|saniti|breakout)/is, "css-declarations", "scripts/test-invariant-properties.mjs"],
  [/\b(?:must|never|shall|required|reject|validate|assert|guarantee|invariant|gate)\b/i, null, null],
];

export function classifyClaim(claim, duplicateOf) {
  if (duplicateOf) return { category: "restates-code-or-types", disposition: "duplicate-text", duplicateOf, verified: true };
  for (const [pattern, contract, evidence] of enforceable) {
    if (pattern.test(claim.text)) return {
      category: "mechanically-enforceable", contract, evidence,
      disposition: contract ? "check-implementation-before-deleting" : "enforcement-gap-review",
      verified: false,
    };
  }
  if (/^```|\b(?:src|scripts|bin)\/[\w./-]+|\b(?:export (?:function|const)|npm (?:run|test)|GET \/api|POST \/api)\b/.test(claim.text)) {
    return { category: "restates-code-or-types", disposition: "verify-reference-before-deleting", verified: false };
  }
  return { category: "irreducible-judgment-candidate", disposition: "manual-semantic-review-and-ablation-required", verified: false };
}

export function inventory(root) {
  const hashes = new Map();
  const files = [];
  for (const file of inventoryFiles(root)) {
    const bytes = fs.readFileSync(path.join(root, file));
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    const duplicateOf = hashes.get(sha256) || null;
    hashes.set(sha256, hashes.get(sha256) || file);
    const claims = claimsOf(bytes.toString("utf8")).map((claim, index) => ({ id: `${file}:${claim.startLine}:${index + 1}`, ...claim, ...classifyClaim(claim, duplicateOf) }));
    files.push({ file, bytes: bytes.length, sha256, duplicateOf, skill: /(?:^|\/)SKILL\.md$/i.test(file), claims });
  }
  const counts = {};
  for (const file of files) for (const claim of file.claims) counts[claim.category] = (counts[claim.category] || 0) + 1;
  return { schemaVersion: 1, generatedAt: new Date().toISOString(), scope: "authored repository text; ignored captures, generated outputs and local tool state excluded", classification: "Conservative triage, not semantic proof. verified=false claims require review; enforceability does not imply enforcement coverage.", files, totals: { files: files.length, bytes: files.reduce((n, file) => n + file.bytes, 0), skills: files.filter((file) => file.skill).length, claims: counts } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = inventory(process.cwd());
  const out = process.argv[2] || "artifacts/instruction-audit/text-inventory.json";
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  const table = ["file\tbytes\tclaims\tduplicateOf", ...report.files.map((file) => `${file.file}\t${file.bytes}\t${file.claims.length}\t${file.duplicateOf || ""}`)];
  fs.writeFileSync(out.replace(/\.json$/, "") + ".tsv", table.join("\n") + "\n");
  console.log(JSON.stringify({ output: out, ...report.totals }));
}
