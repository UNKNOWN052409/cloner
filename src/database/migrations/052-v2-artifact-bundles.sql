-- Give each v2 task one idempotent inventory row for its evidence and one for
-- its generated project. Legacy per-file artifact rows retain their behavior.
CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_v2_bundle_identity
  ON artifacts (task_id, storage_key)
  WHERE artifact_type IN ('evidence-bundle', 'project-bundle');
