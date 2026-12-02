# Task Deletion Ledger Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Preserve a minimal, durable database record whenever an owner-authorized task deletion removes a task row and its cascaded database artifacts.

**Architecture:** Add an append-only deletion ledger with no foreign keys to the deleted task, owner, or organization so the record survives cascades. Make the repository deletion transactional: lock only the matching owner’s task, count its artifact rows, delete it, and insert the minimal ledger record in the same transaction. The API completes this transaction before releasing task sessions, previews, quota, queued work, or the local task directory; a database failure returns a generic error before those side effects.

**Tech Stack:** Node.js ES modules, PostgreSQL, existing `pg` pool and migration runner.

**Spec:** `docs/project-a-remediation-roadmap.md` item 6 and `docs/phase-0-forensic-audit.md` credential-retention and database-deletion findings.

## Global Constraints

- Keep database changes forward-only and additive; do not edit an applied migration.
- Preserve the existing owner check for `task_id` and `user_id`.
- Store no source URL, credentials, cookies, session state, artifact path, or task payload in the deletion record.
- Do not read, rewrite, or remove pre-existing user session captures as part of this slice.
- Do not commit, deploy, or clean unrelated workspace data.
- This slice records deletion of the PostgreSQL task row; it does not claim that filesystem retention or all v2 jobs are covered.

## Review Focus

- A nonexistent task or a task owned by another user produces no deletion record and deletes no row.
- Concurrent deletes of one task produce at most one deletion record.
- A failed ledger insert rolls back the task delete and artifact cascade.
- A successful delete preserves task ID, owner ID, organization ID, artifact count, actor ID, reason, and deletion timestamp without retaining task content.
- A failed database transaction preserves the task's browser session, preview, queue state, quota reservation, and local directory.
- The route does not report successful deletion if the database transaction fails.

---

### Task 1: Add the durable deletion ledger and atomic repository operation

**Files:**
- Create: `src/database/migrations/051-task-deletion-ledger.sql`
- Modify: `src/database/task-repository.js`
- Modify: `scripts/test-artifact-lifecycle.mjs` or create a focused database integration test if its harness cannot verify repository rollback and ownership behavior.
- Modify: `package.json` only if a new test command is needed.

**Interfaces:**
- Consumes: `deleteTask(taskId, userId)` ownership contract and existing `withTransaction(fn)` database helper.
- Produces: `deleteTask(taskId, userId, { actorUserId, reason })`, returning a deletion receipt for a successful owner-matched delete, an idempotent prior receipt for a repeat owner delete, and `null` when no matching task exists.
- Ledger rows contain UUID identifiers, a constrained reason, artifact count, and timestamp only; they do not reference rows that deletion cascades remove.

- [x] Create `scripts/test-task-deletion-ledger.mjs`. Refuse to run unless `CLONER_TEST_DATABASE=1` and `PGDATABASE` is exactly `cloner_test_task_deletion`; call `migrate()` against that isolated database, seed two users plus organization-owned tasks and artifact rows, and exercise the repository and real HTTP delete route.
- [x] Assert that the wrong owner and an unknown UUID return `null` without changing the task or writing a ledger row; assert an owner delete returns the matching task/org/actor IDs and artifact count, removes task/artifacts through the existing cascade, and leaves exactly one deletion record with no task URL or payload columns.
- [x] Assert two concurrent owner deletes yield one newly deleted receipt, one idempotent prior receipt, and one ledger row. Install a temporary trigger that rejects a ledger insert for the route's task, assert the HTTP response is 503 and the local directory, DB task, and artifacts remain; drop the trigger/function and retry the request successfully.
- [x] Run `node scripts/test-task-deletion-ledger.mjs` before implementation and confirm the successful-delete ledger assertion fails because the table/repository behavior is missing.
- [x] Add the migration below, then implement the repository transaction with a task row lock, artifact count, owner-filtered delete, and ledger insert in the same transaction. The receipt includes identifiers, reason, count, and timestamp only.

```sql
CREATE TABLE IF NOT EXISTS task_deletion_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL,
  owner_user_id UUID NOT NULL,
  org_id UUID,
  actor_user_id UUID,
  reason TEXT NOT NULL CHECK (reason IN ('user_request', 'admin', 'retention')),
  artifact_count INTEGER NOT NULL CHECK (artifact_count >= 0),
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

- [x] Run `CLONER_TEST_DATABASE=1 PGDATABASE=cloner_test_task_deletion node scripts/test-task-deletion-ledger.mjs` against a disposable PostgreSQL test database created for this suite; verify the suite refuses any other database name.

### Task 2: Make the API deletion path wait for the recorded database deletion

**Files:**
- Modify: `src/platform/server.js`
- Verify: `scripts/test-task-deletion-ledger.mjs` exercises the actual API delete route with PostgreSQL-backed users and tasks.

**Interfaces:**
- The route passes the authenticated actor ID separately from the task owner ID.
- The route performs no session, preview, quota, queue, or local directory teardown until the repository transaction succeeds; a database failure returns a generic 503 response and leaves the task available for retry.

- [x] Add the route checks to `scripts/test-task-deletion-ledger.mjs`: a foreign owner receives 404 with no side effects; a trigger-induced database failure receives 503 and leaves the local directory and active browser session; an owner retry receives 200 after the trigger is removed.
- [x] Await the repository deletion before runtime teardown; preserve the existing owner authorization and audit event.
- [x] Run `CLONER_TEST_DATABASE=1 PGDATABASE=cloner_test_task_deletion node scripts/test-task-deletion-ledger.mjs` against the disposable database, `npm run test:phase0-hardening`, and `npm run test:production-compose`; confirm the HTTP and transactional assertions pass.

### Task 3: Record evidence and limits

**Files:**
- Modify: `docs/phase-0-forensic-audit.md`
- Modify: `docs/project-a-remediation-roadmap.md`

- [x] Record migration, repository, route, test commands, database environment, and exact outcomes.
- [x] Keep roadmap item 6 in progress because v2 artifact rows, scheduled filesystem deletion, retention scoping, operator key rollout, and pre-existing plaintext cleanup remain open.
