// Request-level SSRF guard for browser contexts (hunt G5.3 fix).
//
// Entry-point URL validation alone cannot stop redirect chains, DNS rebinding,
// or target-page pivots through subresources and WebSockets. Browser contexts
// therefore combine a per-request Playwright route check with a loopback proxy
// that validates and pins the final socket destination. The route check is an
// early filter; the proxy is the final DNS-to-socket boundary.
//
import dns from "node:dns/promises";
import { bus } from "../events.js";
import { isPrivateLiteralIp, isBlockedHostname, allowPrivateTargets, isPrivateTargetAllowlisted } from "./url-guard.js";

let guardSeq = 0;
const wsGuards = new WeakMap();
const pinnedEgressContexts = new WeakSet();

export function markPinnedEgressContext(context) {
  if (!context || (typeof context !== "object" && typeof context !== "function")) {
    throw new TypeError("browser context is invalid");
  }
  pinnedEgressContexts.add(context);
}

// Fresh per-request resolution. Literal IPs are decided without DNS; names
// get an all-family lookup on EVERY request. The pinned proxy uses this same
// decision function and connects to one of the returned addresses directly.
// The broad deployment opt-in and literal-IP fixture exception are read live
// per request; the scoped exception never permits private DNS answers.
export async function resolveHostDecision(host, { lookup = dns.lookup, targetUrl = null } = {}) {
  const lookupHost = String(host || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const verdict = isBlockedHostname(host);
  // literal-decided hosts honor the opt-in; blocklisted NAMES never pass even
  // with it (a hostname spelled "localhost" has no legitimate remote use).
  if (verdict.blocked && !verdict.isLiteral) return { blocked: true, reason: verdict.reason };
  const allowPrivate = allowPrivateTargets();
  if (verdict.blocked && verdict.isLiteral) {
    if (!allowPrivate) {
      try {
        const parsed = new URL(targetUrl);
        const targetHost = parsed.hostname.replace(/^\[|\]$/g, "");
        if (targetHost !== lookupHost || !isPrivateTargetAllowlisted(parsed)) {
          return { blocked: true, reason: verdict.reason };
        }
      } catch {
        return { blocked: true, reason: verdict.reason };
      }
    }
    const family = lookupHost.includes(":") ? 6 : 4;
    return { blocked: false, addresses: [{ address: lookupHost, family }] };
  }
  let addrs;
  try {
    addrs = await lookup(lookupHost, { all: true, verbatim: true });
  } catch {
    return { blocked: true, reason: `hostname ${lookupHost} does not resolve (request dropped)` };
  }
  if (!Array.isArray(addrs) || !addrs.length) return { blocked: true, reason: `hostname ${lookupHost} has no addresses` };
  // Any private address in the answer set is a pivot — same policy as the
  // entry guard (a name resolving to ANY private address is rejected).
  const hit = addrs.find((a) => isPrivateLiteralIp(a.address) === true);
  if (hit && !allowPrivate) return { blocked: true, reason: `hostname ${lookupHost} resolves to a private address (${hit.address}) — request dropped` };
  return { blocked: false, addresses: addrs.map(({ address, family }) => ({ address, family })) };
}

function hostIsPrivateAddress(rawHost) {
  // For a URL hostname: literal IPs via the shared predicate; names are never
  // decided here (post-navigation checks only see what the browser resolved).
  return isPrivateLiteralIp(String(rawHost || "").toLowerCase()) === true;
}

// Attach the guard to a Playwright BrowserContext. Every http(s) request
// leaving the context is validated fresh; blocked requests are aborted with
// reason "blockedbyclient" (visible in the target's devtools as ERR_BLOCKED_BY_CLIENT).
// Returns { id, dispose } — dispose unroutes (test teardown).
export async function attachRequestGuard(context, { logBlocked = true, lookup = dns.lookup } = {}) {
  const id = ++guardSeq;
  const handler = async (route) => {
    let decision = { blocked: false, reason: null };
    try {
      const u = new URL(route.request().url());
      if (!/^https?:$/.test(u.protocol)) {
        decision = { blocked: true, reason: `scheme ${u.protocol} not allowed` };
      } else {
        decision = await resolveHostDecision(u.hostname, { lookup, targetUrl: u });
      }
    } catch {
      decision = { blocked: true, reason: "unparseable request URL" };
    }
    if (decision.blocked) {
      if (logBlocked) {
        try { bus.emit("log", { level: "warn", msg: `[ssrf-guard] blocked request: ${decision.reason}` }); } catch {}
      }
      try { await route.abort("blockedbyclient"); } catch { try { await route.abort(); } catch {} }
      return;
    }
    try { await route.continue(); } catch { /* navigation raced a close — harmless */ }
  };
  await context.route("**/*", handler);
  return {
    id,
    dispose: async () => { try { await context.unroute("**/*", handler); } catch {} },
  };
}

// Post-navigation belt-and-braces: the FINAL url the browser actually landed
// on must pass the same policy. Catches anything that slips between the route
// layer and the renderer (and file:// navigations the route never sees).
export function assertSafeNavigationUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl));
    if (!/^https?:$/.test(u.protocol)) return { ok: false, error: `navigation landed on non-http(s) scheme ${u.protocol}` };
    const verdict = isBlockedHostname(u.hostname);
    const scopedPrivateTarget = isPrivateTargetAllowlisted(u);
    // Same policy as the route layer above: a private literal passes only when
    // the deployment opted in or this exact request URL was allowlisted.
    if (verdict.blocked && !(verdict.isLiteral && (allowPrivateTargets() || scopedPrivateTarget))) {
      return { ok: false, error: `navigation landed on blocked host: ${verdict.reason}` };
    }
    if (!allowPrivateTargets() && !scopedPrivateTarget && hostIsPrivateAddress(u.hostname)) {
      return { ok: false, error: `navigation landed on a private address (${u.hostname})` };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: "navigation url unparseable" };
  }
}

export async function guardPageWebSockets(page, { logBlocked = true, lookup = dns.lookup } = {}) {
  try {
    if (pinnedEgressContexts.has(page.context())) return async () => {};
  } catch {}
  const existing = wsGuards.get(page);
  if (existing) return existing;

  const handler = async (route) => {
    let host = null;
    let decision = { blocked: true, reason: "unparseable WebSocket URL" };
    try {
      const url = new URL(route.url());
      host = url.hostname;
      decision = /^wss?:$/.test(url.protocol)
        ? await resolveHostDecision(host, { lookup, targetUrl: url })
        : { blocked: true, reason: `scheme ${url.protocol} not allowed` };
    } catch {}

    if (decision.blocked) {
      if (logBlocked) {
        try { bus.emit("log", { level: "warn", msg: `[ssrf-guard] blocked WebSocket to ${host || "<unparseable>"}: ${decision.reason}` }); } catch {}
      }
      try { route.close({ code: 1008, reason: "blocked by SSRF guard" }); } catch {}
      return;
    }

    try {
      route.connectToServer();
    } catch {
      try { route.close({ code: 1011, reason: "WebSocket proxy failed" }); } catch {}
    }
  };

  await page.routeWebSocket("**/*", handler);
  let detached = false;
  const detach = async () => {
    if (detached) return;
    detached = true;
    wsGuards.delete(page);
    try { page.removeListener("close", detach); } catch {}
    try { await page.unrouteWebSocket("**/*", handler); } catch {}
  };
  wsGuards.set(page, detach);
  page.once("close", detach);
  return detach;
}
