import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";

const args = process.argv.slice(2);
const value = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const root = process.cwd();
const manifest = JSON.parse(fs.readFileSync(path.join(root, "audit/test-requirements.json"), "utf8"));
const discovered = fs.readdirSync(path.join(root, "scripts")).filter((file) => /^test-.*\.mjs$/.test(file)).map((file) => `scripts/${file}`).sort();
const core = [
  "scripts/test-vision.mjs", "scripts/test-integration.mjs", "scripts/test-blueprint.mjs",
  "scripts/test-auth-session-cookie.mjs", "scripts/test-credential-envelope.mjs",
  "scripts/test-artifact-loader-paths.mjs", "scripts/test-credential-files.mjs",
  "scripts/test-replication-credential-exclusion.mjs", "scripts/test-verification-acceptance.mjs",
  "scripts/test-invariant-properties.mjs", "scripts/test-historical-properties.mjs", "scripts/test-ablation-properties.mjs", "scripts/test-audit-contracts.mjs",
];
let tests = value("--files", "").split(",").filter(Boolean);
if (!tests.length) tests = args.includes("--all") ? discovered : core;
tests = [...new Set(tests)].sort();
for (const file of tests) {
  if (!discovered.includes(file)) throw new Error(`unknown test: ${file}`);
}
const shard = value("--shard", "1/1").split("/").map(Number);
if (shard.length !== 2 || shard.some((number) => !Number.isSafeInteger(number) || number < 1) || shard[0] > shard[1]) throw new Error("invalid --shard i/n");
tests = tests.filter((_, index) => index % shard[1] === shard[0] - 1);
const jobs = Number(value("--jobs", String(Math.min(4, os.availableParallelism?.() || 2))));
const timeoutMs = Number(value("--timeout", "180000"));
if (!Number.isSafeInteger(jobs) || jobs < 1 || jobs > 50 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error("invalid jobs/timeout");
if (args.includes("--list")) {
  console.log(JSON.stringify(tests.map((file) => ({ file, ...(manifest.tests.find((entry) => entry.file === file) || {}) })), null, 2));
  process.exit(0);
}
const output = path.resolve(value("--output", `artifacts/checks/shard-${shard[0]}.json`));
fs.mkdirSync(path.dirname(output), { recursive: true });
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-checks-"));
const directories = ["src", "bin", "platform-ui", "dashboard", "public", "fixtures", "scripts", "docs", "k8s", "audit", "templates"];
const rootFiles = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isFile() && !/^(?:\.env(?:\.|$)|cloner\.config\.json$)|\.(?:log|key)$/.test(entry.name)).map((entry) => entry.name);
let cursor = 0;
const results = [];
const started = performance.now();
function save() {
  fs.writeFileSync(output, JSON.stringify({ schemaVersion: 1, jobs, shard, selected: tests.length, completed: results.length, passed: results.length === tests.length && results.every((result) => result.exitCode === 0 && !result.timedOut), durationMs: performance.now() - started, results: [...results].sort((a, b) => a.file.localeCompare(b.file)) }, null, 2) + "\n");
}
async function run(file, index) {
  const workspace = path.join(temporary, String(index));
  fs.mkdirSync(workspace);
  for (const directory of directories) {
    if (fs.existsSync(path.join(root, directory))) fs.cpSync(path.join(root, directory), path.join(workspace, directory), { recursive: true });
  }
  for (const name of rootFiles) fs.copyFileSync(path.join(root, name), path.join(workspace, name));
  fs.symlinkSync(path.join(root, "node_modules"), path.join(workspace, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const logFile = path.join(path.dirname(output), file.replaceAll("/", "-") + ".log");
  const log = fs.openSync(logFile, "w");
  const begin = performance.now();
  let timedOut = false;
  const child = spawn(process.execPath, [file], {
    cwd: workspace, stdio: ["ignore", log, log], detached: process.platform !== "win32",
    env: { ...process.env, CLONER_CHECK_WORKSPACE: workspace },
  });
  const timer = setTimeout(() => {
    timedOut = true;
    if (process.platform !== "win32") {
      try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    } else child.kill("SIGKILL");
  }, timeoutMs);
  const outcome = await new Promise((resolve) => {
    child.once("error", (error) => resolve({ exitCode: null, error: error.message }));
    child.once("close", (exitCode, signal) => resolve({ exitCode, signal }));
  });
  clearTimeout(timer);
  fs.closeSync(log);
  const result = { file, ...outcome, timedOut, durationMs: performance.now() - begin, log: path.relative(root, logFile) };
  results.push(result);
  save();
  console.log(`${result.exitCode === 0 && !timedOut ? "PASS" : "FAIL"} ${file} ${Math.round(result.durationMs)}ms${timedOut ? " TIMEOUT" : ""}`);
  fs.rmSync(workspace, { recursive: true, force: true });
}
try {
  await Promise.all(Array.from({ length: Math.min(jobs, tests.length) }, async () => {
    while (cursor < tests.length) { const index = cursor++; await run(tests[index], index); }
  }));
  save();
} finally { fs.rmSync(temporary, { recursive: true, force: true }); }
if (results.length !== tests.length || results.some((result) => result.exitCode !== 0 || result.timedOut)) process.exitCode = 1;
