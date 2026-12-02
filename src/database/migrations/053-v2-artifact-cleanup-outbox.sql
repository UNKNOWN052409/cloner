-- Durable, path-free intent for cleaning up v2 task bundles after deletion.
-- The path is derived from the generated job ID and database-owned org scope.
CREATE TABLE IF NOT EXISTS task_artifact_cleanup_jobs (
  task_id UUID PRIMARY KEY,
  job_id TEXT NOT NULL
    CHECK (job_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  org_id UUID,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_token UUID,
  lease_until TIMESTAMPTZ,
  last_error TEXT CHECK (last_error IS NULL OR last_error = 'cleanup_failed'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  CHECK (
    (status = 'processing' AND lease_token IS NOT NULL AND lease_until IS NOT NULL)
    OR (status <> 'processing' AND lease_token IS NULL AND lease_until IS NULL)
  ),
  CHECK (
    (status = 'completed' AND completed_at IS NOT NULL)
    OR (status <> 'completed' AND completed_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_task_artifact_cleanup_pending
  ON task_artifact_cleanup_jobs (next_attempt_at, created_at)
  WHERE status <> 'completed';
