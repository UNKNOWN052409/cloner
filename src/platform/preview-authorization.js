/**
 * Explicit organization scope must describe the owner of the requested job.
 * Membership alone is not enough: a user may belong to multiple organizations,
 * and silently serving an Org A preview while the request selected Org B
 * crosses the caller's active tenant context.
 */
export function previewTenantScopeMatches(job, tenantScope) {
  if (!tenantScope) return true;
  if (tenantScope.orgId) return job?.owner?.orgId === tenantScope.orgId;
  return !job?.owner?.orgId;
}
