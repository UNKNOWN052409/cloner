# Organization-Scoped V2 Artifact Storage Plan

**Goal:** Store organization-owned v2 evidence and generated project output under `artifacts/<orgId>/<jobId>` while preserving legacy resolution for existing and personal artifacts.

**Architecture:** Carry the already-authorized organization ID through the internal v2 queue payload. The shared exploration pipeline selects the existing org-scoped artifact store for those jobs and retains managed legacy storage when no organization is selected. Inventory accepts only the two explicit layouts: a managed legacy root entry or an organization entry whose manifest organization matches its exact relative path.

**Constraints:**

- Derive `orgId` from the authenticated tenant scope already attached by the API; never accept it from the task body.
- Preserve personal/anonymous legacy paths and existing artifact reads.
- Keep project output as a sibling of the evidence directory so reconstruction/export contracts remain intact.
- Validate org and job IDs as single safe path segments before directory creation.
- Do not move or backfill existing output.
- Verify inventory, scheduled retention, explicit deletion, export path resolution, and the live exploration pipeline with synthetic fixtures.

## Tasks

1. [x] **Carry tenant scope to storage.** Include the server-selected `orgId` in the internal v2 payload; have `runPipelineJob` pass it to `runExplorationJob`; create the organization store under the artifacts root while keeping the no-org path unchanged.
2. [x] **Validate and inventory both supported layouts.** Harden `createOrgArtifactStore` path segments and update bundle collection to accept either a matching managed-legacy marker or a matching organization marker/path.
3. [x] **Prove integration.** Add a real synthetic exploration run under an organization, exercise org-scoped evidence/project inventory and deletion through the HTTP/database regression, and verify the legacy path remains supported.
4. [x] **Record exact results and limits.** Run lifecycle, managed-pipeline, task-deletion, reconstruction, and security checks; document that personal storage, historical backfill, and process-loss recovery remain separate work.

## Execution record

- [x] Lifecycle suite passed 80/80, including safe path rejection, both supported layouts, organization/path mismatch rejection, org deletion retention, paired expiry, and database tombstones.
- [x] Managed exploration suite passed 6/6; it produced both a legacy managed job and an organization-scoped job from the same local fixture, then swept both evidence/project pairs.
- [x] The guarded PostgreSQL/HTTP deletion suite passed 20/20 with all 19 migrations. It confirmed the server-selected organization travels in the queue payload, bundle keys include the org path, and completed plus active DELETE remove paired output.
- [x] Reconstruction aggregate passed: reconstruction 14/14, website understanding 79/79, workspace reconstruction 83/83.
- [x] Security/hardening passed: Phase 0 96/96, security hardening 73/73, queue memory plus mocked QueueEvents deferred-cleanup checks passed.
- [x] Fresh isolated production Compose passed with all 19 migrations and a live Redis/BullMQ org-owned v2 job; it confirmed the org path is visible while the job is still exploring, all three verifier stages, 4/4 flow cases, and 3/3 viewport comparisons passed, and the test removed only its own containers, volumes, and temporary files.
- [x] The same production Compose suite deleted a second org-owned task while it was still exploring, asserted `cleanupPending: true`, and verified the live QueueEvents completion removed both evidence and project directories.
- Residual limits: personal per-user filesystem layout and historical backfill remain separate work. Durable deferred-delete recovery is recorded in `2026-11-28-durable-deferred-delete-recovery.md`; actual API-process restart during an active worker remains a production acceptance check.
