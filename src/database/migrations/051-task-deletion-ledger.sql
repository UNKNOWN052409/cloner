-- Migration 051: durable, privacy-minimal task deletion records.
--
-- This ledger deliberately has no foreign keys to tasks, users, or
-- organizations. It must survive the task/artifact/event cascades it records
-- and account or organization cleanup. Do not add task content, URLs, storage
-- paths, credentials, or request payloads here.
CREATE TABLE IF NOT EXISTS task_deletion_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL UNIQUE,
  owner_user_id UUID NOT NULL,
  org_id UUID,
  actor_user_id UUID,
  reason TEXT NOT NULL CHECK (reason IN ('user_request', 'admin', 'retention')),
  artifact_count INTEGER NOT NULL CHECK (artifact_count >= 0),
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_task_deletion_records_owner_deleted
  ON task_deletion_records (owner_user_id, deleted_at DESC);

CREATE INDEX IF NOT EXISTS idx_task_deletion_records_org_deleted
  ON task_deletion_records (org_id, deleted_at DESC)
  WHERE org_id IS NOT NULL;
