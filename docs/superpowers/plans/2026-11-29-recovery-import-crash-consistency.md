# Recovery Import Crash Consistency Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make validated recovery imports recoverable after API-process termination by journaling filesystem promotion, serializing import and reconciliation across API processes, and preserving owner-scoped behavior.

**Architecture:** Keep ZIP parsing, context validation, evidence hashing, owner derivation, and the existing artifact layout unchanged. Write a durable `.txn` descriptor in the recovery registry before promoting final paths, use PostgreSQL transaction-scoped advisory locks for each job ID, and make one idempotent reconciliation routine finish or safely reject interrupted work. Registry shell updates become atomic; authenticated list, get, and resume flows validate and authorize a journal before invoking reconciliation.

**Tech Stack:** Node.js ES modules and `node:fs`, Express recovery routes, PostgreSQL advisory transaction locks through `src/database/client.js`, and process-level regression scripts.

**Spec:** `docs/superpowers/specs/2026-11-29-recovery-import-crash-consistency-design.md`

## Global Constraints

- “An import is not reported successful until both its final artifact state and recovery shell are committed.”
- “Once a durable transaction journal exists, a process exit cannot leave final recovery data permanently unregistered. A later authorized request can finish the import.”
- “The recovery journal and registry are safe across API processes that share PostgreSQL, `artifacts`, and `platform-data`.”
- “Reconciliation is idempotent, tenant-scoped, path-confined, and fails closed on ambiguous filesystem state.”
- “Existing import, list, get, and resume response shapes remain unchanged for successful operations.”
- “Pre-journal validation failures leave no promoted artifact or project output.”
- Make manifest re-keying and lifecycle updates atomic same-directory JSON replacements; the transaction journal carries fixed lifecycle values for retry idempotence.
- “The guarantee covers process termination and restart while the configured volumes persist.” It does not cover power loss before filesystem flush, volume loss, storage corruption, or isolated replicas.
- Keep ZIP validation, evidence hashing, owner derivation, and same-volume artifact promotion unchanged.
- Use the existing PostgreSQL pool and `withTransaction(fn)`; use its checked-out client for the advisory lock and do not make a second pooled query inside the locked transaction.
- Keep journal files on the recovery registry volume with the `.txn` suffix; use `.txn.tmp` only for private temporary journal files so the existing `*.json` shell enumeration cannot read them as shells.
- After durable journal publication, never recursively delete paths named by that journal during ordinary error cleanup.
- Never place session credentials or credential materialization paths in the transaction descriptor.
- Preserve the current dirty worktree: do not stage, commit, reset, clean, or edit unrelated files.

## Review Focus

- Malformed journal data or symlinked/junctioned paths must fail closed without outside writes; Task 2 pins this in filesystem-state tests.
- A non-owner or former organization member must receive the existing not-found response without promoting paths or changing a journal; Task 4 pins this through authenticated route tests.
- A partial `.txn.tmp` from a killed writer must not be mistaken for a journal, and the bounded reaper must not delete a live import's temporary file; Tasks 3 and 4 pin both cases.
- A committed shell beside a stale journal must retain its newer state; Tasks 2 and 3 pin this across repeated reconciliation.
- Two API processes reconciling the same job must produce one consistent shell without overwriting later shell state; Task 4 pins this with concurrent child processes.

---

### Task 1: Make Recovery Registry Writes Atomic and Add Journal Paths

**Files:**
- Modify: `src/platform/session-recovery.js` — recovery path helpers and registry read/write helpers near `recoveryDir()`.
- Modify: `scripts/test-recovery-shell-paths.mjs` — path confinement and registry suffix regression.

**Interfaces:**
- Preserve `recoveryDir(base)`, `recoveryShellPath(jobId, base)`, `loadRecoveryShell(jobId, base)`, `saveRecoveryShell(shell, base)`, `listRecoveryShells(base)`, and `deleteRecoveryShell(jobId, base)` call signatures.
- Add exported `recoveryTransactionPath(jobId, base)` for `<jobId>.txn`.
- Add internal `atomicWriteRecoveryJson(target, value, { exclusive = true, temporaryPath = null } = {})`; it creates a same-directory private temporary file, writes and syncs complete JSON, closes it, then renames it into place and removes only a temp created by that invocation after caught failures. Shell writes use a random temp name; journal publication uses the exact `<jobId>.txn.tmp` name with exclusive creation.
- `listRecoveryShells(base)` must continue to return only valid `*.json` shells; `.txn` and `.txn.tmp` files are never parsed as shells.

- [x] **Step 1: Add failing registry and journal-path assertions**

In `scripts/test-recovery-shell-paths.mjs`, import `recoveryTransactionPath` and `listRecoveryShells`, then add a valid journal-shaped `.txn` file and an invalid temporary `.txn.tmp` file beside the valid shell. Assert that the transaction path remains inside `platform-data/recovery`, listing returns only the valid shell, and traversal IDs are rejected by both path builders.

```js
const transactionPath = recoveryTransactionPath(validShell.jobId, base);
fs.writeFileSync(transactionPath, JSON.stringify({ jobId: validShell.jobId }));
fs.writeFileSync(`${transactionPath}.tmp`, "{");
const listed = listRecoveryShells(base);
check("transaction files are not exposed as recovery shells",
  listed.length === 1 && listed[0].jobId === validShell.jobId);
saveRecoveryShell({ ...validShell, status: "resuming" }, base);
check("shell replacement remains complete JSON",
  JSON.parse(fs.readFileSync(recoveryShellPath(validShell.jobId, base), "utf8")).status === "resuming");
```

- [x] **Step 2: Run the focused regression and confirm the new assertions fail**

Run: `node scripts/test-recovery-shell-paths.mjs`

Expected: module loading fails because `recoveryTransactionPath` is not yet exported; this is the new assertion's expected red state.

- [x] **Step 3: Add the safe transaction path and atomic JSON writer**

Implement the path helper using `isSafeArtifactSegment(jobId)`. For shell JSON, use a random same-directory temporary name opened with exclusive creation and mode `0600`; write all bytes, call `fs.fsyncSync(fd)`, close the descriptor, and rename the temporary file to the target. On a caught write or rename error, close any open descriptor, remove only the temporary file, then rethrow. Update `saveRecoveryShell()` to use the helper so status changes also publish complete JSON atomically.

```js
export function recoveryTransactionPath(jobId, base = process.cwd()) {
  if (!isSafeArtifactSegment(jobId)) throw new Error("recovery job id must be a safe path segment");
  return path.join(recoveryDir(base), `${jobId}.txn`);
}
```

- [x] **Step 4: Run the focused regression and verify atomic shell replacement**

Run: `node scripts/test-recovery-shell-paths.mjs`

Expected: all traversal assertions pass, the valid shell remains readable after an update, and list output contains no `.txn` or `.txn.tmp` entries.

### Task 2: Add Validated Journals and Idempotent Reconciliation

**Files:**
- Modify: `src/platform/session-recovery.js` — journal schema/path validation, advisory-lock helper, filesystem promotion reconciliation.
- Create: `scripts/test-recovery-import-journal.mjs` — deterministic journal and path-state tests.

**Interfaces:**
- Add an internal versioned journal descriptor containing `formatVersion`, safe `jobId`, `owner`, `orgId`, validated `shell`, fixed `lifecyclePatch`, `stagingDir`, `artifactsDir`, `projectDir`, and `projectRestored`.
- Add `validateRecoveryTransaction(journal, { jobId, base })`; it validates descriptor shape, identity agreement, safe segments, canonical roots, and non-symlink directory ancestry before mutation.
- Add `loadRecoveryTransaction(jobId, base)`; it reads only `<jobId>.txn`, enforces a 64 MiB size bound, parses JSON, validates it, and returns `null` when absent without mutating the filesystem.
- Add `withRecoveryImportLock(jobId, operation)`; it calls `withTransaction(client => ...)`, executes `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))` with `recovery-import:${jobId}`, then calls `operation(client)`.
- Add `publishRecoveryTransaction(journal, base)`; while holding the per-job lock, it uses exclusive `<jobId>.txn.tmp` creation, full write, `fs.fsyncSync()`, close, and atomic rename to `<jobId>.txn`.
- Add `reconcileRecoveryImportLocked(jobId, base)`; callers must invoke it only inside `withRecoveryImportLock()`. It validates before mutation, promotes or recognizes each expected path, finalizes manifest and lifecycle state, installs a shell atomically if none exists, removes the journal only after shell commitment, and returns the committed shell.
- Add `writeRecoveryManifestAtomically(artifactsBase, artifactsDir, manifest)`; it validates the artifact directory and regular manifest target, writes and syncs a same-directory temp file, then renames it over `manifest.json`. Reconciliation removes only its known `.manifest.recovery.tmp` file before retrying and only while a validated journal exists with no committed shell.
- Export the transaction primitives from `session-recovery.js` for same-process regression scripts; do not add an HTTP endpoint for direct journal publication or reconciliation.
- A repeated reconciliation with an existing shell must preserve the existing shell bytes/state and only remove the stale journal after validating the transaction identity.

- [x] **Step 1: Write failing tests for journal validation and promotion-state decisions**

Create a temp base and a journal fixture with the exact descriptor fields in `scripts/test-recovery-import-journal.mjs`. Import transaction helpers from `src/platform/session-recovery.js` and invoke reconciliation through `withRecoveryImportLock(jobId, () => reconcileRecoveryImportLocked(jobId, base))`. Exercise valid descriptor parsing; reject mismatched job IDs, unsafe owner/path segments, paths outside their expected roots, symlinked staging or destination paths, and malformed JSON through `loadRecoveryTransaction()`. Assert rejection leaves an outside sentinel and every journal-referenced path unchanged. Add source-only and destination-only cases for both project and artifact promotion, plus ambiguous both-exist and neither-exists cases.

```js
check("source-only artifact state is promotable",
  await expectReconcile({ artifactSource: true, artifactDestination: false }) === "committed");
check("ambiguous artifact state preserves journal and both paths",
  await expectReconcile({ artifactSource: true, artifactDestination: true }) === "rejected");
check("journal path escape leaves outside sentinel unchanged",
  fs.readFileSync(outsideSentinel, "utf8") === "unchanged");
```

- [x] **Step 2: Run the journal regression and confirm it fails on missing reconciliation**

Run: `node scripts/test-recovery-import-journal.mjs`

Expected: the test fails because the journal validator and reconciliation behavior are not implemented.

- [x] **Step 3: Implement lock, validation, journal publication, and idempotent reconciliation**

Import `withTransaction` from `src/database/client.js`. Keep extraction and evidence hashing outside the advisory lock. Under the lock, validate canonical expected paths and symlink-free ancestry, then accept only source-present/destination-absent or source-absent/destination-present for each promotion. Treat both-present, both-absent, unsafe, or contradictory states as errors that preserve the `.txn`. If a valid committed shell already exists, do not replace it with the journal's older shell.

```js
async function withRecoveryImportLock(jobId, operation) {
  return withTransaction(async (client) => {
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [`recovery-import:${jobId}`],
    );
    return operation(client);
  });
}
```

- [x] **Step 4: Run journal tests and shell-path regression**

Run: `node scripts/test-recovery-import-journal.mjs`

Run: `node scripts/test-recovery-shell-paths.mjs`

Expected: valid promotion states reconcile once and then no-op safely; ambiguous states preserve the journal; all malformed or escaping cases leave outside sentinels unchanged; registry listing still ignores transaction files.

Verified on November 29, 2026: `node scripts/test-recovery-import-journal.mjs` passed 21/21 checks against the local development PostgreSQL service; `node scripts/test-recovery-shell-paths.mjs` passed 14/14 checks; both modified modules passed `node --check`.

### Task 3: Journal Imports and Prove Crash Recovery at Every Durable Boundary

**Files:**
- Modify: `src/platform/session-recovery.js` — integrate import commit path and remove unsafe post-promotion cleanup.
- Create: `scripts/test-recovery-import-crash-consistency.mjs` — parent runner, fixture builder, and child-process modes for import, crash, and recovery.

**Interfaces:**
- `importRecoveryPackage()` keeps its current parameters and success response. It validates and extracts first, constructs the complete journal descriptor, then enters `withRecoveryImportLock()`, publishes the journal, and calls `reconcileRecoveryImportLocked()`.
- The child runner starts itself with `process.execPath` and explicit test-only arguments. Child failpoints are active only when `NODE_ENV === "test"` and `CLONER_RECOVERY_TEST_FAILPOINT` names one of the declared points; they terminate with exit code `73`.
- Test failpoints: `journal-temp-created`, `journal-published`, `project-promoted`, `artifact-promoted`, `manifest-written`, `lifecycle-temp-written`, `lifecycle-written`, `shell-installed`, `journal-removed`, and `shell-update-temp-written`.

- [x] **Step 1: Create a synthetic valid export package and child-process crash assertions**

In the regression script, create an isolated valid package from `buildContext()` and `writeContextJson()` with a small manifest, evidence file, and restored project `index.html`; archive it with `Compress-Archive` on Windows or `zip` elsewhere. Spawn explicit test-child modes with `NODE_ENV=test` and named failpoints, and require exit code `73`. The pre-fix unregistered-artifact crash was already reproduced and recorded in `docs/project-a-remediation-roadmap.md`; the regression now pins each durable boundary in the repaired flow.

```js
const child = spawnSync(process.execPath, [scriptPath, "--child-import", zipPath, base], {
  env: { ...process.env, NODE_ENV: "test", CLONER_RECOVERY_TEST_FAILPOINT: point },
  encoding: "utf8",
});
check(`${point} child exits at the requested boundary`, child.status === 73);
```

- [x] **Step 2: Run the focused crash regression and verify each boundary state**

Run: `node scripts/test-recovery-import-crash-consistency.mjs`

Expected: each child exits `73` only at its selected failpoint. A pre-publication crash leaves private staging and a `.txn.tmp` but no final output; every post-publication crash leaves a valid journal or committed shell, and reconciliation completes the import.

- [x] **Step 3: Replace the current promotion block with journal-driven commit**

Construct the shell and descriptor before promoting any final path. After journal publication, let reconciliation perform project promotion, context removal, artifact promotion, manifest re-keying, lifecycle writing, shell installation, and journal removal. Before journal publication, caught failures remove only the private temp journal and staging tree. After publication, caught failures preserve the journal and all journal-owned final paths, perform at most one bounded reconciliation retry under a fresh lock, and return success only if a committed shell is available.

Add failpoint calls immediately after each named operation, `lifecycle-temp-written` after the lifecycle temp file is fully written but before rename, and `shell-update-temp-written` after a shell update temp file is fully written but before rename. Do not expose failpoint configuration through HTTP or request data. Keep the ordinary build's failpoint path inert unless the process is explicitly running the test child mode. The test runner uses `spawnSync()` with a timeout and checks both the requested exit code and exact on-disk state for each point.

- [x] **Step 4: Run every child crash boundary and verify reconciliation invariants**

Run: `node scripts/test-recovery-import-crash-consistency.mjs`

Expected: each import child exits `73`; a fresh authorized recovery request completes every post-publication import; the pre-publication temp crash leaves no final artifact; exactly one owner-visible shell agrees with manifest, lifecycle, evidence, and restored-project state; a reconstruction-pending export remains resumable without a project directory; no final artifact remains without a valid journal or committed shell. A lifecycle-temp crash leaves the previous manifest parseable and reconciliation removes only the transaction-owned temp. A separate shell update child exits after the atomic temp write, and the parent confirms the previous shell remains complete and parseable.

Verified on November 29, 2026: `node scripts/test-recovery-import-crash-consistency.mjs` passed 33/33 process-boundary and shell-atomicity checks against the local development PostgreSQL service. The crash runner exercises direct authorized reconciliation; HTTP route discovery and membership re-checks remain Task 4.

### Task 4: Authorize Route Reconciliation and Reap Stale Journal Temps Safely

**Files:**
- Modify: `src/platform/session-recovery.js` — list/get/resume journal discovery, owner-first reconciliation, bounded temp reaper.
- Modify: `scripts/test-recovery-import-crash-consistency.mjs` — unauthorized, active-writer, stale-temp, and concurrent-process cases.

**Interfaces:**
- Add internal `reconcileAuthorizedRecoveryImport(jobId, identity, base)`; it loads and validates a journal without mutation, derives the owner scope, calls `canAccessShell()` before taking the reconciliation action, and returns the existing not-found error for unauthorized callers.
- `GET /`, `GET /:jobId`, and `POST /:jobId/resume` retain successful response shapes and reconcile a journal only after `reconcileAuthorizedRecoveryImport()` authorizes the caller.
- Add internal `reapRecoveryJournalTemps(base, limit = 32)`; it considers at most 32 safe `<jobId>.txn.tmp` files per invocation, attempts `pg_try_advisory_xact_lock(hashtextextended($1, 0))`, and rechecks that both `.txn` and `.json` are absent before deleting a temp.

- [x] **Step 1: Add HTTP and multi-process authorization cases**

Extend the process regression to start the router with an authenticated fixture identity. For a journal owned by another user, assert GET, list, and resume return the existing 404 and the journal/artifact hashes remain unchanged. Register fixture users through the existing auth service, create an organization with `createOrganization()`, add the second user with `addOrgMember()`, then revoke that membership with `removeOrgMember()` and verify the revoked member can no longer trigger reconciliation. Start two child route processes against the same pending journal and assert both terminate successfully while one consistent shell remains. Hold a matching advisory lock in one process while the authenticated-list reaper runs and assert it skips the temp file.

```js
check("unauthorized GET cannot reconcile pending import",
  response.status === 404 &&
  hashTree(base) === beforeHash &&
  fs.existsSync(transactionPath));
check("concurrent reconcilers preserve one committed shell",
  concurrentResponses.every((response) => response.status === 200) &&
  committedShellCount(base) === 1);
```

- [x] **Step 2: Confirm the pre-fix route gap and exercise the authorization regression**

Run: `node scripts/test-recovery-import-crash-consistency.mjs`

Before implementation, source inspection confirmed that list enumerated only `*.json` shells and get/resume loaded only committed shells, so a transaction-only import was not discoverable. After implementation, the regression verifies unauthorized no-mutation behavior and authorized reconciliation through the HTTP routes.

- [x] **Step 3: Add auth-first discovery and the bounded locked reaper**

For list, validate each transaction before using its owner fields; authorize through the same owner or live organization-membership check as committed shells; only then reconcile. For get and resume, validate the decoded job ID before disk access, load the shell or journal, authorize, reconcile, then return or resume the resulting shell. Map malformed and unauthorized journal cases to not-found without exposing journal fields. Run temp reaping during authenticated list handling and before a new import; skip unsafe filenames, active locks, and any job with a journal or shell.

- [x] **Step 4: Run process, route, and path tests**

Run: `node scripts/test-recovery-import-crash-consistency.mjs`

Run: `node scripts/test-recovery-shell-paths.mjs`

Expected: unauthorized requests do not mutate state; authorized requests recover pending imports; concurrent reconcilers leave one consistent shell and do not overwrite a later shell state; the reaper removes only abandoned private temp files and never removes an active import's temp.

Verified on November 30, 2026: `node scripts/test-recovery-import-crash-consistency.mjs` passed 42/42 checks, including HTTP authorization, revoked organization membership, process concurrency, the 32-file reaper bound, and active-lock preservation. `node scripts/test-recovery-import-journal.mjs` passed 21/21, `node scripts/test-recovery-shell-paths.mjs` passed 14/14, and `npm run test:recovery-zip-security` passed 22/22.

### Task 5: Wire the Regression into Project Gates and Record Evidence

**Files:**
- Modify: `package.json` — add a focused command and include it in the PostgreSQL-backed `test:phase45` sequence.
- Modify: `docs/project-a-remediation-roadmap.md` — replace the open crash-consistency finding with measured implementation and verification evidence while retaining acceptance limits.
- Modify: `docs/superpowers/specs/2026-11-29-recovery-import-crash-consistency-design.md` — mark implementation status only after checks pass.

- [x] **Step 1: Add focused and phase-level commands**

Add `"test:recovery-import-journal": "node scripts/test-recovery-import-journal.mjs"` and `"test:recovery-import-crash-consistency": "node scripts/test-recovery-import-crash-consistency.mjs"`. Place both after recovery ZIP security and before context export in `test:phase45`. Keep them out of `test:phase0-hardening`, which is intended to run without the PostgreSQL integration dependency.

Verified in `package.json`: both focused scripts are available and both suites run in `test:phase45` after ZIP security and before context export. They remain out of `test:phase0-hardening`.

- [x] **Step 2: Run the focused recovery checks against the development PostgreSQL service**

Run these commands from the repository root with the local development PostgreSQL service available:

```text
npm run test:recovery-import-crash-consistency
npm run test:recovery-import-journal
npm run test:context-export
npm run test:recovery-zip-security
npm run test:recovery-shell-paths
npm run test:phase0-hardening
```

Expected: each command exits successfully. The crash regression reports every crash point, authorization case, path case, reaper case, and concurrent-reconciler case as passing.

Verified November 30, 2026: crash consistency 42/42, journal 21/21, context export 74/74, ZIP security 22/22, recovery shell paths 14/14, and the Phase 0 hardening command passed. The two synthetic context-export resume visual checks still report `completed_with_limitations` and `passed=false`; this is recorded as a reconstruction-acceptance limitation.

- [x] **Step 3: Run the existing Phase 4.5 and production Compose restart gates**

Run: `npm run test:phase45`

Run: `npm run test:production-compose`

Expected: existing recovery response contracts and production Compose volume/restart checks remain passing. Do not run tests against a configured production database; use the repository's local development PostgreSQL service or a disposable test instance.

Verified November 30, 2026: `npm run test:phase45` passed, including OAuth 68/68, billing 45/45, ZIP security 22/22, journal 21/21, crash consistency 42/42, context export 74/74, ad providers 97/97, and ad rendering 46/46. The ad-rendering fixture now reads the generated artifact from the test sandbox, renders it through a test-only loopback deployment server, and confirms the authenticated platform raw-artifact URL still returns 410 without clone HTML. `npm run test:production-compose` passed its isolated seven-service deployment, migration, network-boundary, worker/reconstruction, API-restart-recovery, and scoped-cleanup checks.

- [x] **Step 4: Record exact evidence and remaining acceptance limits**

Update the roadmap with exact command outcomes and test counts from this run. Keep Project A marked **not accepted** and production **not ready** unless authorized reference-site reconstruction acceptance, production capacity evidence, and independent review have also passed. Mark the spec implemented only if all applicable checks pass; otherwise record the failing command and retain its open status.

The roadmap and spec record the implementation and these outcomes. Project A remains **not accepted** and production remains **not ready**: authorized reference-site acceptance, broad production capacity evidence, and independent review remain open.

## Plan Self-Review

- **Spec coverage:** Journal publication and fsync, PostgreSQL cross-process locking, idempotent reconciliation, artifact and project promotions, atomic manifest re-keying and lifecycle restoration with fixed timestamps, atomic shell replacement, authorization-before-mutation, locked bounded temp reaping, process-crash injection, malformed-journal and path-confinement tests, concurrency, package scripts, roadmap evidence, deployment assumptions, and acceptance limits are assigned to Tasks 1–5.
- **Placeholder scan:** No TODO, TBD, “write tests for the above,” or unspecified implementation step remains. Every code change has a concrete file, interface, action, command, and expected result.
- **Type and interface consistency:** `recoveryTransactionPath(jobId, base)`, `validateRecoveryTransaction(journal, { jobId, base })`, `loadRecoveryTransaction(jobId, base)`, `withRecoveryImportLock(jobId, operation)`, `publishRecoveryTransaction(journal, base)`, `reconcileRecoveryImportLocked(jobId, base)`, `reconcileAuthorizedRecoveryImport(jobId, identity, base)`, and `reapRecoveryJournalTemps(base, limit)` are defined before later tasks depend on them.
- **Review focus:** Each of the five listed failure classes maps to an explicit regression in Tasks 2–4.
- **Scope:** This plan covers the single recovery-import transaction subsystem. It does not claim Project A acceptance, broad production readiness, automatic cleanup of unjournaled staging directories, aggregate replica quotas, or power-loss durability.
