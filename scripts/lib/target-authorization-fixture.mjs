import { runExplorationJob } from "../../src/pipeline/exploration-pipeline.js";
import { normalizeTargetAuthorization } from "../../src/security/target-authorization.js";

// Automatically attest only to loopback fixtures started and controlled by
// the test process. External targets must carry an explicit claim at the call
// site so a generic test helper cannot silently authorize a public website.
export function authorizeFixtureTarget(method, route, body) {
  const pathname = String(route || "").split("?")[0];
  if (!/^POST$/i.test(method) ||
      !["/api/tasks", "/api/jobs/explore"].includes(pathname) ||
      !body || typeof body !== "object" || Array.isArray(body) ||
      typeof body.url !== "string" || body.targetAuthorization !== undefined) {
    return body;
  }
  let target;
  try {
    target = new URL(body.url);
  } catch {
    return body;
  }
  if (!/^https?:$/.test(target.protocol)) return body;
  const hostname = target.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "::1") {
    return body;
  }
  return {
    ...body,
    targetAuthorization: { authorized: true, scope: "full-site" },
  };
}

export function fixtureTargetAuthorization(url, { scope = "full-site", instructions = "" } = {}) {
  let target;
  try {
    target = new URL(String(url));
  } catch {
    throw new Error("fixture target authorization requires an HTTP(S) loopback URL");
  }
  if (!/^https?:$/.test(target.protocol) ||
      !["localhost", "127.0.0.1", "::1"].includes(target.hostname.replace(/^\[|\]$/g, "").toLowerCase())) {
    throw new Error("fixture target authorization is restricted to HTTP(S) loopback URLs");
  }
  return normalizeTargetAuthorization(url, { authorized: true, scope }, { instructions });
}

export function runFixtureExplorationJob(options) {
  if (!options || typeof options !== "object" || typeof options.url !== "string") {
    throw new Error("fixture exploration requires a URL");
  }
  return runExplorationJob({
    ...options,
    targetAuthorization: options.targetAuthorization || fixtureTargetAuthorization(options.url),
  });
}
