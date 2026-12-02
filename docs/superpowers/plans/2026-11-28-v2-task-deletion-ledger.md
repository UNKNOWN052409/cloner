# V2 Task Deletion Ledger Plan

**Goal:** Extend the durable deletion ledger to authenticated v2 jobs whose task mirrors are stored in PostgreSQL.

**Architecture:** Keep the v2 database mirror promise, row ID, and creator ID on the internal queue entry. The existing owner-authorized DELETE route waits for a pending mirror, then uses the repository's transaction to delete the task and write its durable receipt before cancelling queued work or releasing other runtime state. Organization collaborators remain actors; the task creator remains the database-row owner.

**Scope:** This records the v2 task-row deletion. It does not delete artifact directories or the sibling generated project directory, change queue cancellation semantics, or claim scheduled filesystem/database artifact synchronization.

## Constraints

- Keep the ledger privacy-minimal and reuse the existing task deletion transaction.
- Preserve existing job-owner authorization and org-membership checks.
- Do not expose database IDs or promises through API responses or task-list projections.
- A delayed v2 mirror insert must not survive a successful DELETE without a corresponding receipt.
- Tests use a disposable PostgreSQL database named `cloner_test_task_deletion` and unique test-owned trigger names.
- Do not remove or rewrite existing project outputs.

## Tasks

1. **Prove the gap first.** Extend `scripts/test-task-deletion-ledger.mjs` with an authenticated v2 submission intercepted by a held queue executor, a delayed task-mirror insert, and an immediate DELETE. Assert the mirror row is gone and one ledger receipt remains; capture a red result before implementation.
2. **Attach and await v2 mirror state.** Store the mirror promise, task row ID, and creator ID only on the internal queue entry. Persist the selected organization on the task mirror. In DELETE, await any pending mirror before calling the existing repository transaction; preserve generic failure handling before teardown.
3. **Verify and record.** Run the isolated deletion-ledger suite, targeted syntax and diff checks, then document exact outcomes and remaining filesystem-retention gaps.

## Execution record

- [x] Added a delayed-mirror regression; it failed before the route change because v2 DELETE left the task row and created no receipt.
- [x] Added a held, browser-free v2 queue fixture. An organization member can delete the creator's job; the ledger records the creator, selected org, and acting member.
- [x] Injected a ledger-write failure on the v2 path; the route returns 503 and keeps the database task and queue job available for retry.
- [x] Added a mirror-insert failure regression; it failed against the prior route because DELETE cancelled a job with no database receipt, then passed after DELETE was made to retry mirror creation and fail closed.
- [x] `node scripts/test-task-deletion-ledger.mjs` passed 16/16 against a disposable PostgreSQL 16 container with a tmpfs data directory and all 18 migrations.
- [x] `npm run test:phase0-hardening` passed 96/96 after the route change; the harness intentionally used its memory queue and an unreachable database endpoint, so this is route/security regression coverage rather than database-backed readiness evidence.
- [x] Targeted Node syntax checks and `git diff --check` passed after the documentation update.

