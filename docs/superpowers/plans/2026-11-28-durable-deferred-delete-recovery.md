# Durable Deferred Artifact Deletion Recovery Plan

**Goal:** Finish cleanup of an explicitly deleted v2 task after the API process loses its in-memory queue callback.

**Design:** Insert a minimal cleanup intent in the same database transaction as the task-deletion receipt. Persist only the generated job ID and database-owned organization ID; derive the artifact path through the existing validated resolver. Recovery checks the durable queue state, removes unstarted BullMQ work, waits while a worker is active, and applies the existing marker-gated paired sweep only after execution ends.

**Safety constraints:**

- No URLs, task content, credentials, absolute paths, or user-supplied scope are stored in the cleanup intent.
- A Redis state lookup error is `unknown`; recovery must leave the intent pending.
- Active jobs are never swept. Waiting jobs are removed before cleanup.
- Missing output is an idempotent success. Existing output without a matching lifecycle marker remains untouched and pending.
- Cleanup claims expire so another API process can recover after a crash.

## Tasks

1. [x] Add a durable cleanup-intent table and transactionally write it with v2 task deletion.
2. [x] Add BullMQ/memory execution-state inspection and lease-based cleanup recovery.
3. [x] Wire immediate deferred completion, startup recovery, and periodic retries through the same cleanup routine.
4. [x] Test transactional intent, active/waiting/terminal queue states, marker failures, and fresh-runner recovery; record limitations.

## Execution record

- [x] Migration `053-v2-artifact-cleanup-outbox.sql` creates a path-free outbox row atomically with the task deletion receipt.
- [x] The shared recovery service claims with an expiring lease and fencing token, preserves unknown/active work, removes queued BullMQ work, validates the exact lifecycle scope, and retries cleanup safely.
- [x] The guarded PostgreSQL integration passed 28/28 against a fresh disposable database with all 20 migrations. The disposable container was removed.
- [x] The worker queue suite passed all memory and mocked BullMQ checks. Its real Redis smoke is skipped when Redis is unavailable.
- [x] The production Compose suite passed with a live Redis/BullMQ active delete and verified `cleanupPending: true`, paired filesystem removal, and an outbox row in `completed`.
- Residual limit: the integration discards the in-memory cleanup callback and uses a fresh recovery service, but has not killed/restarted the API process during a live active worker.
