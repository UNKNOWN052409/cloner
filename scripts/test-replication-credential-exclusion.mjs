import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { replicateOnComplete } from "../src/storage/artifact-replication.js";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-replication-credentials-"));
const jobId = "replication-credential-test";
const source = path.join(base, "artifacts", jobId);
const regionRoot = path.join(base, "replicas", "test-region");
const region = { name: "test-region", root: regionRoot, lat: null, lon: null };
const regions = { enabled: true, regions: [region] };

try {
  fs.mkdirSync(path.join(source, "pages", "auth"), { recursive: true });
  fs.mkdirSync(path.join(source, "auth"), { recursive: true });
  fs.mkdirSync(path.join(source, "auth-sessions"), { recursive: true });
  fs.mkdirSync(path.join(source, "private"), { recursive: true });
  fs.mkdirSync(path.join(source, "reports"), { recursive: true });
  fs.writeFileSync(path.join(source, "manifest.json"), JSON.stringify({ jobId, status: "completed" }));
  fs.writeFileSync(path.join(source, "pages", "index.html"), "<html>safe clone</html>");
  fs.writeFileSync(path.join(source, "pages", "auth", "index.html"), "<html>site auth route</html>");
  fs.writeFileSync(path.join(source, "auth", "session.json"), '{"cookies":[{"value":"synthetic-auth-canary"}]}');
  fs.writeFileSync(path.join(source, "auth-sessions", "session-1.json"), '{"origins":[]}');
  fs.writeFileSync(path.join(source, "private", "cookies.json"), '[{"value":"synthetic-cookie-canary"}]');
  fs.writeFileSync(path.join(source, "reports", "session-state.json"), '{"value":"synthetic-session-canary"}');
  fs.writeFileSync(path.join(base, "outside-source-canary.txt"), "synthetic-outside-target");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(path.join(base, "outside-source-canary.txt"), path.join(source, "pages", "outside-link.txt"), "file");
    symlinkCreated = true;
  } catch {}

  const first = replicateOnComplete({ jobId, base, regions });
  assert.equal(first.replicated.length, 1);
  assert.equal(first.failed.length, 0);
  const replica = first.replicated[0].dir;
  assert.equal(first.replicated[0].ok, true);
  assert.equal(fs.readFileSync(path.join(replica, "pages", "index.html"), "utf8"), "<html>safe clone</html>");
  assert.equal(fs.readFileSync(path.join(replica, "pages", "auth", "index.html"), "utf8"), "<html>site auth route</html>");
  for (const rel of [
    "auth",
    "auth-sessions",
    "private",
    "reports/session-state.json",
    ...(symlinkCreated ? ["pages/outside-link.txt"] : []),
  ]) {
    assert.equal(fs.existsSync(path.join(replica, rel)), false, `replica must exclude ${rel}`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(replica, "replication-manifest.json"), "utf8"));
  assert.deepEqual(manifest.files.map((file) => file.path), [
    "manifest.json",
    "pages/auth/index.html",
    "pages/index.html",
  ]);
  assert.ok(fs.existsSync(path.join(source, "auth", "session.json")), "origin remains untouched");

  // Simulate files left by an older replication version. A refreshed replica
  // must replace that tree instead of retaining credential files outside the
  // new filtered manifest.
  fs.mkdirSync(path.join(replica, "private"), { recursive: true });
  fs.mkdirSync(path.join(replica, "auth"), { recursive: true });
  fs.writeFileSync(path.join(replica, "private", "cookies.json"), "synthetic-stale-cookie");
  fs.writeFileSync(path.join(replica, "auth", "session.json"), "synthetic-stale-session");
  fs.writeFileSync(path.join(replica, "stale-only.txt"), "stale");

  const refreshed = replicateOnComplete({ jobId, base, regions });
  assert.equal(refreshed.replicated.length, 1);
  assert.equal(refreshed.failed.length, 0);
  for (const rel of ["auth", "auth-sessions", "private", "reports/session-state.json", "stale-only.txt"]) {
    assert.equal(fs.existsSync(path.join(replica, rel)), false, `refreshed replica must not retain ${rel}`);
  }
  const refreshedManifest = JSON.parse(fs.readFileSync(path.join(replica, "replication-manifest.json"), "utf8"));
  assert.deepEqual(refreshedManifest.files.map((file) => file.path), [
    "manifest.json",
    "pages/auth/index.html",
    "pages/index.html",
  ]);

  console.log(`PASS  replication excludes authentication, sensitive files${symlinkCreated ? ", and symlinks" : ""}`);
  console.log("PASS  refreshed replicas remove stale sensitive and non-source files");
  console.log("PASS  origin artifacts remain unchanged");
  console.log("\nRESULT: PASS (3 checks passed)");
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}
