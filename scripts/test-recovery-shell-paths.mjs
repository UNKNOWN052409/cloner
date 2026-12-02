import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import {
  createRecoveryRouter,
  recoveryShellPath,
  recoveryTransactionPath,
  listRecoveryShells,
  saveRecoveryShell,
} from "../src/platform/session-recovery.js";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-recovery-paths-"));
let server = null;
const results = [];
const check = (name, ok) => {
  results.push(Boolean(ok));
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
};

try {
  const recoveryDirectory = path.join(base, "platform-data", "recovery");
  fs.mkdirSync(recoveryDirectory, { recursive: true });
  const outsideShellPath = path.join(base, "platform-data", "outside.json");
  fs.writeFileSync(outsideShellPath, JSON.stringify({
    jobId: "outside",
    kind: "recovery-shell",
    status: "recoverable",
    owner: { userId: "fixture-owner", orgId: null },
    secretMarker: "outside-recovery-file",
  }));

  const validShell = {
    jobId: "rec-fixture-0123456789abcdef01234567",
    kind: "recovery-shell",
    status: "recoverable",
    owner: { userId: "fixture-owner", orgId: null },
  };
  saveRecoveryShell(validShell, base);

  const app = express();
  app.use("/api/recovery", createRecoveryRouter({
    base,
    authRequired: (req, _res, next) => {
      req.userId = "fixture-owner";
      req.userRole = "user";
      next();
    },
  }));
  server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });

  const origin = `http://127.0.0.1:${server.address().port}`;
  const validResponse = await fetch(`${origin}/api/recovery/${validShell.jobId}`);
  const validBody = await validResponse.json();
  check(
    "safe recovery IDs still resolve for their owner",
    validResponse.status === 200 && validBody.jobId === validShell.jobId,
  );

  const transactionPath = recoveryTransactionPath(validShell.jobId, base);
  check(
    "recovery transaction path remains inside its registry directory",
    transactionPath === path.join(recoveryDirectory, `${validShell.jobId}.txn`),
  );
  fs.writeFileSync(transactionPath, JSON.stringify({ jobId: validShell.jobId }));
  fs.writeFileSync(`${transactionPath}.tmp`, "{");
  const listedShells = listRecoveryShells(base);
  check(
    "transaction and temporary files are not exposed as recovery shells",
    listedShells.length === 1 && listedShells[0].jobId === validShell.jobId,
  );

  saveRecoveryShell({ ...validShell, status: "resuming" }, base);
  check(
    "shell replacement remains complete JSON",
    JSON.parse(fs.readFileSync(recoveryShellPath(validShell.jobId, base), "utf8")).status === "resuming",
  );

  for (const traversalId of ["../outside", "..\\outside"]) {
    const traversalResponse = await fetch(
      `${origin}/api/recovery/${encodeURIComponent(traversalId)}`,
    );
    const traversalBody = await traversalResponse.text();
    check(
      `encoded ${traversalId.includes("\\") ? "backslash" : "slash"} traversal cannot read a sibling recovery file`,
      traversalResponse.status === 404 && !traversalBody.includes("outside-recovery-file"),
    );
    const traversalResumeResponse = await fetch(
      `${origin}/api/recovery/${encodeURIComponent(traversalId)}/resume`,
      { method: "POST" },
    );
    check(
      `encoded ${traversalId.includes("\\") ? "backslash" : "slash"} traversal cannot resume a sibling recovery record`,
      traversalResumeResponse.status === 404,
    );

    let pathBuilderRejected = false;
    try { recoveryShellPath(traversalId, base); } catch { pathBuilderRejected = true; }
    check(
      `recovery shell path builder rejects ${traversalId.includes("\\") ? "backslash" : "slash"} traversal`,
      pathBuilderRejected,
    );

    let transactionPathBuilderRejected = false;
    try { recoveryTransactionPath(traversalId, base); } catch { transactionPathBuilderRejected = true; }
    check(
      `recovery transaction path builder rejects ${traversalId.includes("\\") ? "backslash" : "slash"} traversal`,
      transactionPathBuilderRejected,
    );

    let saveRejected = false;
    try { saveRecoveryShell({ ...validShell, jobId: traversalId }, base); } catch { saveRejected = true; }
    check(
      `recovery shell writer rejects ${traversalId.includes("\\") ? "backslash" : "slash"} traversal`,
      saveRejected,
    );
  }
} catch (error) {
  console.error(error);
  results.push(false);
} finally {
  if (server) await new Promise((resolve) => server.close(resolve));
  fs.rmSync(base, { recursive: true, force: true });
}

console.log(`\n${results.filter(Boolean).length}/${results.length} recovery shell path checks passed`);
if (results.some((result) => !result)) process.exitCode = 1;
