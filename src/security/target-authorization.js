const TARGET_SCOPES = new Set(["full-site", "single-page", "custom"]);

function parseTargetOrigin(rawUrl) {
  let target;
  try {
    target = new URL(String(rawUrl ?? ""));
  } catch {
    throw new Error("target URL is invalid");
  }
  if (!/^https?:$/.test(target.protocol) || target.username || target.password) {
    throw new Error("target authorization requires an HTTP(S) URL without embedded credentials");
  }
  return target.origin;
}

function collectRoutePaths(clause) {
  const matches = String(clause || "").match(/\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*/g) || [];
  return [...new Set(matches.map((value) => {
    const path = value.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
    return path.startsWith("/") && !path.includes("..") ? path : null;
  }).filter(Boolean))];
}

function parseCustomRouteScope(instructions) {
  const routes = { include: [], exclude: [] };
  for (const clause of String(instructions || "").split(/[;\n]+|(?<=\.)\s+/).map((part) => part.trim()).filter(Boolean)) {
    const include = /\b(only|just|sirf|limit to|restrict to)\b/i.test(clause);
    const exclude = /\b(exclude|skip|without|ignore|no need for|do not clone|don't clone|not the)\b/i.test(clause);
    if (!include && !exclude) continue;
    routes[include ? "include" : "exclude"].push(...collectRoutePaths(clause));
  }
  routes.include = [...new Set(routes.include)];
  routes.exclude = [...new Set(routes.exclude)];
  if (!routes.include.length && !routes.exclude.length) {
    throw new Error("custom target scope must name route paths such as /pricing or /blog");
  }
  return routes;
}

function routeMatches(pathname, prefix) {
  if (prefix === "/") return pathname === "/";
  const normalized = prefix.replace(/\/+$/, "");
  return pathname === normalized || pathname.startsWith(normalized + "/");
}

function normalizedPagePath(pathname) {
  return String(pathname || "/").replace(/\/+$/, "") || "/";
}

// Guard actual browser navigations as well as the route-discovery queue. This
// prevents an interaction, redirect, or popup from fetching a page outside the
// caller's attested origin and route scope.
export function navigationIsInTargetScope(targetUrl, navigationUrl, authorization) {
  let source;
  let destination;
  try {
    source = new URL(String(targetUrl || ""));
    destination = new URL(String(navigationUrl || ""), source);
  } catch {
    return false;
  }
  if (!/^https?:$/.test(source.protocol) ||
      !/^https?:$/.test(destination.protocol) ||
      destination.username || destination.password ||
      !authorization ||
      source.origin !== authorization.targetOrigin ||
      destination.origin !== authorization.targetOrigin) {
    return false;
  }
  if (authorization.scope === "full-site") return true;
  if (authorization.scope === "single-page") {
    return normalizedPagePath(source.pathname) === normalizedPagePath(destination.pathname);
  }
  if (authorization.scope === "custom") {
    return routeIsInTargetScope(source.href, destination.href, authorization);
  }
  return false;
}

export function createTargetScopeRouteHandler(targetUrl, authorization, onBlocked = () => {}) {
  return async (route) => {
    const request = route.request();
    if (request.isNavigationRequest() && !navigationIsInTargetScope(targetUrl, request.url(), authorization)) {
      let destinationPath = "<invalid>";
      try { destinationPath = new URL(request.url()).pathname; } catch {}
      try { onBlocked(destinationPath); } catch {}
      try { await route.abort("blockedbyclient"); } catch { try { await route.abort(); } catch {} }
      return;
    }
    try { await route.fallback(); } catch { /* navigation raced a close */ }
  };
}

// Acknowledgements are claims made by the caller, not proof of site ownership.
// The server supplies the origin and timestamp so the record cannot be moved
// to a different target or backdated by a request payload.
export function normalizeTargetAuthorization(rawUrl, claim, { instructions = "" } = {}) {
  if (!claim || typeof claim !== "object" || Array.isArray(claim) || claim.authorized !== true) {
    throw new Error("explicit target authorization is required");
  }
  const scope = claim.scope;
  if (!TARGET_SCOPES.has(scope)) {
    throw new Error('target authorization scope must be "full-site", "single-page", or "custom"');
  }
  let routes = null;
  if (scope === "custom") routes = parseCustomRouteScope(instructions);
  const normalized = {
    schemaVersion: 1,
    authorized: true,
    targetOrigin: parseTargetOrigin(rawUrl),
    scope,
    acknowledgedAt: new Date().toISOString(),
  };
  if (routes) normalized.routes = routes;
  if (routes?.include?.length || routes?.exclude?.length) {
    const sourcePath = new URL(String(rawUrl)).pathname;
    if (!routeIsInTargetScope(rawUrl, rawUrl, normalized)) {
      throw new Error(`target URL path ${sourcePath} is outside the custom target scope`);
    }
  }
  return normalized;
}

export function applyTargetScopeInstructions(scope, instructions = "") {
  const text = String(instructions || "").trim();
  if (scope !== "single-page" || /\blimit to this page only\b/i.test(text)) return text;
  return ["limit to this page only; do not follow other routes.", text].filter(Boolean).join(" ");
}

export function applyTargetScopePolicy(policy, scope) {
  if (scope !== "single-page") return policy;
  const source = policy && typeof policy === "object" ? policy : {};
  return {
    ...source,
    budgets: { ...(source.budgets || {}), maxRoutes: 1 },
  };
}

export function routeIsInTargetScope(targetUrl, routeUrl, authorization) {
  if (!authorization || authorization.scope !== "custom") return true;
  let route;
  try {
    route = new URL(String(routeUrl || ""), parseTargetOrigin(targetUrl));
  } catch {
    return false;
  }
  if (route.origin !== authorization.targetOrigin) return false;
  const filters = authorization.routes;
  if (!filters || !Array.isArray(filters.include) || !Array.isArray(filters.exclude)) return false;
  if (filters.include.length && !filters.include.some((prefix) => routeMatches(route.pathname, prefix))) return false;
  if (filters.exclude.some((prefix) => routeMatches(route.pathname, prefix))) return false;
  return true;
}

// Revalidate the server-normalized record immediately before browser work. This
// protects queue/worker handoffs from losing or mismatching the acknowledgement.
export function assertTargetAuthorization(rawUrl, authorization) {
  if (!authorization || typeof authorization !== "object" || Array.isArray(authorization) ||
      authorization.schemaVersion !== 1 || authorization.authorized !== true) {
    throw new Error("target authorization is missing or invalid");
  }
  const targetOrigin = parseTargetOrigin(rawUrl);
  if (authorization.targetOrigin !== targetOrigin) {
    throw new Error("target authorization does not match the target origin");
  }
  if (!TARGET_SCOPES.has(authorization.scope)) {
    throw new Error("target authorization scope is invalid");
  }
  if (authorization.scope === "custom") {
    const routes = authorization.routes;
    if (!routes || !Array.isArray(routes.include) || !Array.isArray(routes.exclude) ||
        (!routes.include.length && !routes.exclude.length) ||
        [...routes.include, ...routes.exclude].some((route) =>
          typeof route !== "string" || !/^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/.test(route) || route.includes("..")
        ) ||
        !routeIsInTargetScope(rawUrl, rawUrl, authorization)) {
      throw new Error("custom target authorization route scope is invalid or excludes the target URL");
    }
  }
  const acknowledgedAt = Date.parse(authorization.acknowledgedAt);
  if (!Number.isFinite(acknowledgedAt) || acknowledgedAt > Date.now() + 60_000) {
    throw new Error("target authorization timestamp is invalid");
  }
  return authorization;
}

export const TARGET_AUTHORIZATION_SCOPES = Object.freeze([...TARGET_SCOPES]);
