# Recovery Import Crash Consistency

**Status:** Implemented; Project A acceptance remains open
**Date:** 2026-11-29
**Scope:** Phase 0 / Project A recovery-import hardening

## Implementation and verification

Implemented on November 30, 2026 in `src/platform/session-recovery.js`, with filesystem, PostgreSQL-backed crash, concurrency, authorization, and stale-temp reaper coverage. `npm run test:recovery-import-crash-consistency` passed 42/42; `npm run test:recovery-import-journal` passed 21/21; and `node scripts/test-recovery-shell-paths.mjs` passed 14/14.

The refreshed `npm run test:phase0-hardening` command passed, including target authorization 30/30, Phase 0 hardening 125/125, WebRTC and supplied-credential egress probes, recovery shell paths 14/14, and all platform UI shell checks. `npm run test:phase45` passed its OAuth 68/68, billing 45/45, ZIP security 22/22, recovery journal 21/21, crash consistency 42/42, context export 74/74, ad providers 97/97, and ad-rendering 46/46 suites. The ad-rendering test now serves generated output only from its temporary test deployment and confirms that the authenticated platform continues to reject raw executable artifact URLs.

`npm run test:production-compose` passed the isolated seven-service production stack, all 20 migrations, renderer network/resource limits, loopback-only API publishing, internal Compose networking, production worker/reconstruction and active-delete paths, API restart recovery, and cleanup of only the test-owned resources. The context-export fixtures still finish both visual-verification resumes as `completed_with_limitations` with `passed=false`; those synthetic results do not count as Project A acceptance.

## Problem and evidence

Before this implementation, `importRecoveryPackage()` promoted a restored project directory, deleted the extracted `context.json`, renamed the remaining extracted tree into its final artifact directory, wrote lifecycle metadata, then wrote the recovery shell to `platform-data/recovery/<jobId>.json`. These paths span the `artifacts` and `platform-data` volumes, so ordinary exception cleanup did not cover a process exit between filesystem operations.

A child-process fault injection exited immediately after the final artifact-directory rename. The observed state was one promoted artifact directory, no recovery-shell record, and no `context.json`. The import could not be resumed or found through the recovery registry. The finding and current non-acceptance status are recorded in `docs/project-a-remediation-roadmap.md` under “Recovery shell path confinement and crash consistency.”

The earlier registry writer used `writeFileSync()` directly. A process exit during a shell update could therefore also leave a truncated JSON file.

## Goals and invariants

1. An import is not reported successful until both its final artifact state and recovery shell are committed.
2. Once a durable transaction journal exists, a process exit cannot leave final recovery data permanently unregistered. A later authorized request can finish the import.
3. The recovery journal and registry are safe across API processes that share PostgreSQL, `artifacts`, and `platform-data`.
4. Reconciliation is idempotent, tenant-scoped, path-confined, and fails closed on ambiguous filesystem state.
5. Existing import, list, get, and resume response shapes remain unchanged for successful operations.
6. Pre-journal validation failures leave no promoted artifact or project output.
7. The guarantee covers process termination and restart while the configured volumes persist. It does not cover sudden power loss before the filesystem flushes data, volume loss, storage corruption, or replicas whose artifact and platform-data volumes are isolated.

## Approaches considered

### Roll back ordinary errors only

Retain the current promotion sequence and improve its `catch` cleanup. This handles thrown errors but cannot run after process termination, so it does not fix the reproduced failure.

### Filesystem write-ahead journal with PostgreSQL advisory locking — recommended

Persist a per-import journal in the existing recovery registry volume before promoting final paths. Use a transaction-scoped PostgreSQL advisory lock to serialize import and reconciliation for a job ID across API processes. Reconciliation infers completed filesystem operations from source and destination existence and safely finishes the remainder. This preserves the current storage layout and needs no schema migration.

### Database transaction ledger

Add a recovery-import table and persist transaction phases in PostgreSQL. Filesystem operations would still need reconciliation because they cannot participate in a PostgreSQL transaction. This adds a migration and another source of transaction state without removing the journal and filesystem checks required by the recommended approach.

## Architecture and data flow

The import continues to extract and validate the archive under `artifacts/.recovery-staging`. No change is made to ZIP validation, evidence hashing, owner derivation, or the existing same-volume artifact promotion.

After validation, the importer obtains `pg_advisory_xact_lock(hashtextextended('recovery-import:' || $1, 0))`, binding the safe job ID as `$1`, through the existing dedicated-client transaction pattern. It creates a transaction descriptor containing a format version, safe job ID, owner and organization scope, validated shell data, the staging directory, and the expected artifact and project directories. It creates a unique `<jobId>.txn.tmp` file under `platform-data/recovery` with exclusive creation, writes the descriptor, calls `fs.fsyncSync()` on that file, closes it, then atomically renames it to `<jobId>.txn`. The `.txn` suffix is intentional: the current shell registry reads `*.json`, and an import journal must never be mistaken for a committed shell. The journal and shell registry are on the same volume.

Once the journal rename succeeds, the importer then:

1. Promotes the restored project tree when present.
2. Removes `context.json` from the published artifact tree; the validated context remains in the journal and is copied into the recovery shell.
3. Promotes the remaining staging tree to the final artifact directory.
4. Re-keys the manifest and writes lifecycle metadata.
5. Atomically installs the recovery shell using a same-directory temporary file and rename.
6. Removes the journal and any now-empty staging directory.

The transaction lock is held only across this short commit sequence. Archive extraction and evidence hashing remain outside it. Code inside the lock must use the checked-out transaction client and must not make a second query through the pool.

The same reconciliation routine serves both the initial importer and recovery routes. For each expected promotion, it accepts exactly one of these states:

- Source exists, destination does not: perform the rename.
- Source does not exist, destination exists: the rename already completed.
- Both exist, neither exists, or a path is a symlink or escapes its expected root: fail closed and preserve the journal for investigation.

If the recovery shell already exists while a journal remains, the shell is the committed state; reconciliation preserves it and removes the stale journal. It never replaces an existing shell with the older initial shell from a leftover journal.

Manifest re-keying and lifecycle metadata updates during reconciliation use atomic same-directory JSON replacement. A process exit during a temporary write therefore leaves the prior complete manifest intact; reconciliation removes only its known transaction-owned temporary manifest file before retrying. The journal carries the fixed lifecycle values so retries do not alter the import timestamp or expiry.

An exit while writing the temporary journal can leave a private `*.txn.tmp` file, but no final artifact has been promoted. A temp-file reaper examines at most 32 matching files per invocation and removes a file only after acquiring `pg_try_advisory_xact_lock(hashtextextended('recovery-import:' || $1, 0))` for its safe job ID and rechecking that neither a published journal nor a shell exists. An active importer holds the matching lock from before temp-file creation through journal removal, so the reaper skips its file. Reaping is performed during authenticated recovery-list handling and before a new import. The reaper ignores unknown filenames and never reads a temp file as a shell or transaction journal.

## Authorization and error handling

The list, get, and resume routes inspect transaction journals as well as committed shells. Before a route-triggered reconciliation, each route validates the journal structure and paths, then calls the existing `canAccessShell()` owner or live organization-membership check. Unauthorized callers receive the existing not-found response and cannot trigger promotion or learn journal metadata.

Journal filenames and all job and organization path components use the existing safe-segment rules. The journal is treated as untrusted on read: its schema, owner fields, job ID, and canonical paths are checked before filesystem mutation. Directory checks reject symlinks and junctions.

Before the journal rename succeeds, caught failures remove the temporary journal file and import staging directory and do not expose final paths. A process exit in this window may leave the private temp file for the locked reaper. After the journal rename succeeds, failures preserve the journal and any promoted paths so a later reconciliation can continue. The importer makes one bounded reconciliation attempt before returning an error; it returns success only after the shell is committed. It does not recursively delete promoted data while a durable journal refers to it.

Recovery-shell writes, including status updates made during resume, use an atomic same-directory replace so readers see either the old complete JSON or the new complete JSON. On POSIX filesystems, the recovery directory uses mode `0700` and journal, shell, and temporary files use mode `0600`; Windows tests verify the corresponding access behavior supported by that filesystem. Temporary registry files are removed after successful rename or a caught write failure.

The transaction descriptor contains the validated exported context that the recovery shell needs. It must not contain session credentials or introduce any credential materialization path.

## Failure recovery and operational behavior

An exit before the journal is durable can leave a staging directory and/or a private journal temp file. Existing usage accounting continues to count staging data; automatic cleanup for unjournaled staging directories remains out of scope because it needs a separate safe liveness policy. The small journal temp file is removed by the locked reaper.

An exit after journal durability leaves enough metadata to complete the import. The next authenticated list, get, or resume request by an authorized owner or organization member discovers the journal, serializes reconciliation through PostgreSQL, and completes the shell registration. The API does not need a startup scan, and unauthenticated requests do not cause recovery work.

PostgreSQL must be available to commit or reconcile an import. If it is unavailable before journal creation, the import fails before promotion. If it becomes unavailable after journal creation, the journal remains and a later authorized request can retry.

The deployment contract for multi-process safety is shared access to the same PostgreSQL database and both named volumes. The checked-in production Compose file mounts `artifacts` and `platform-data` into the API service and uses PostgreSQL; multi-host deployments must provide shared storage with the required atomic rename semantics.

## Verification plan

Add a focused process-level regression using a disposable PostgreSQL instance and child processes. Test-only failpoints terminate the importer during temporary-journal writing and after each durable boundary: journal publication, project promotion, artifact promotion, manifest/lifecycle writes, shell installation, and journal removal. A fresh process then invokes the authorized recovery path, verifies that the temp reaper removes an abandoned private journal temp without touching active imports, and checks:

- Exactly one recovery shell is visible to the owner.
- The artifact tree, restored project state, manifest, and lifecycle metadata agree with the shell.
- A reconstruction-pending import remains resumable without a project directory.
- No final artifact is left without either a valid journal or a committed shell; an exit before journal publication leaves no final artifact.
- An unauthorized identity receives not-found and does not mutate the journal or artifact tree.
- Two concurrent reconcilers produce one consistent committed shell without overwriting a later shell state.
- Malformed journals, unsafe IDs, and symlinked or escaping paths fail closed without outside writes.
- Atomic shell updates remain parseable when a child exits during a test-injected write.

Run the focused crash-consistency regression, `npm run test:context-export`, `npm run test:recovery-zip-security`, `npm run test:recovery-shell-paths`, and `npm run test:phase0-hardening`. Retain the existing production Compose restart-recovery gate. Report synthetic visual-verification results as limitations when they remain `completed_with_limitations`; they are not Project A acceptance evidence.

## Out of scope and acceptance limits

- Automatic deletion of staging directories created before a journal was durable.
- Aggregate storage quotas or admission control across API replicas.
- Concurrent resume serialization after an import has committed.
- Sudden power loss before filesystem data is flushed, storage-volume loss or corruption, or non-atomic rename implementations.
- Authorized reference-site reconstruction acceptance, broad production capacity evidence, or independent reviewer sign-off.

This design closes the demonstrated unregistered-artifact process-crash window when its storage and database deployment assumptions hold. It does not by itself establish Project A acceptance or production readiness.
