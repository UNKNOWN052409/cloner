# Pinned Browser Egress Implementation Plan

> **For agentic workers:** Implement the tasks in order. Keep this work uncommitted in the current worktree.

**Goal:** Close the DNS validation-to-connect gap for remote-site capture by making the browser's network socket use an address that the server-side policy has just validated.

**Architecture:** Each guarded Playwright context receives an authenticated loopback HTTP proxy. The existing request route remains an early filter; the proxy independently resolves and validates each HTTP, HTTPS `CONNECT`, and WebSocket destination, then connects to the exact address from that resolution. The browser continues to request the original hostname, preserving cookies, virtual hosting, and TLS SNI.

**Tech Stack:** Node.js `http`, `net`, `dns/promises`, Playwright BrowserContext proxy settings, existing `src/security/url-guard.js` policy.

**Spec:** `docs/phase-0-forensic-audit.md` and the user's Master Engineering Directive attachment.

## Global Constraints

- Never connect to an address that was not returned by the validating resolution.
- Reject a hostname if any returned address is private unless the existing explicit `CLONER_ALLOW_PRIVATE_TARGETS=1` opt-in applies.
- Keep the existing HTTP and WebSocket early guards.
- Keep proxy listeners on loopback, require a per-instance random proxy credential for ordinary HTTP and upgrade requests, and close them with their browser context.
- Accept that Chromium does not forward the configured proxy credential on its WebSocket `CONNECT` path; keep that listener loopback-only and apply the same hostname policy and pinned connection before opening a tunnel.
- Keep local clone-rendering and visual-acceptance contexts outside the remote-site proxy boundary.
- Do not access or alter protected user data, commit, or deploy.

## Review Focus

- Host resolves publicly in the route guard and privately at the proxy: the proxy must reject before a socket reaches the private fixture.
- Host resolves to several addresses including one private address: reject the entire destination set.
- A public host resolves to multiple public addresses: connect only to one address from that exact resolution while retaining the original Host header and TLS hostname.
- Proxy is contacted without its per-instance credentials: return 407 and open no upstream socket.
- Context creation or closure fails partway through: close the proxy listener and tracked sockets.

### Task 1: Share the validated address decision

**Files:**
- Modify: `src/security/request-guard.js`
- Test: `scripts/test-phase0-hardening.mjs`

**Interfaces:**
- `resolveHostDecision(host, { lookup } = {})` returns `{ blocked, reason, addresses }`; `addresses` is present only for an approved host and contains the exact resolver records used by the caller.
- The request guard continues to use the same private-address and explicit-opt-in rules.

- [x] Add regression checks for mixed public/private answers, exact public address records, and bracketed IPv6 hostname normalization.
- [x] Export the shared decision function, accept an injectable resolver for deterministic tests, and return the approved resolver records.
- [x] Run `node --check src/security/request-guard.js` and the security regression suite.

Example contract:

```js
const decision = await resolveHostDecision("capture.example", {
  lookup: async () => [
    { address: "203.0.113.8", family: 4 },
    { address: "127.0.0.1", family: 4 },
  ],
});
assert.equal(decision.blocked, true);
```

### Task 2: Add the pinned loopback proxy

**Files:**
- Create: `src/security/pinned-egress-proxy.js`
- Test: `scripts/test-phase0-hardening.mjs`

**Interfaces:**
- `startPinnedEgressProxy({ resolveHost } = {})` resolves to `{ server, url, username, password, close }`.
- `close()` stops accepting connections, destroys active proxy/upstream sockets, and is safe to call more than once.

- [x] Add regression tests for unauthenticated HTTP rejection, private-address rejection, pinned HTTP forwarding, and HTTPS `CONNECT` tunneling.
- [x] Implement HTTP forwarding and `CONNECT` using `resolveHostDecision`'s returned address records; never pass the destination hostname to a second resolver at socket connect time.
- [x] Require random per-instance proxy credentials for HTTP and upgrade requests; bind only to `127.0.0.1`. The CONNECT handler accepts unauthenticated browser tunnels because Chromium omits those credentials on WebSocket CONNECT, but still applies the same host decision before every tunnel.
- [x] Add bounded upstream connection timeouts and generic 403/407/502 responses that do not expose resolver details.
- [x] Run the focused proxy tests and syntax checks.

### Task 3: Attach proxy lifecycle to every remote-site context

**Files:**
- Modify: `src/browser.js`
- Modify: `src/exploration/authenticated-session.js`
- Test: `scripts/test-phase0-hardening.mjs`

**Interfaces:**
- `newContext(browser, options)` starts the proxy when `requestGuard` is enabled, passes its authenticated settings to `browser.newContext`, attaches the existing request guard, and closes the proxy on context close or setup failure.
- `newContext` accepts an `egressProxyFactory` dependency for deterministic local regression tests; production defaults to `startPinnedEgressProxy`.

- [x] Add an end-to-end DNS-split test: the early guard sees a public hostname answer while the proxy resolver sees a loopback answer; assert the private fixture receives zero requests.
- [x] Add an explicit local-test opt-in case that reaches only the fixture through the proxy.
- [x] Change authenticated-session setup to use the shared guarded-context helper while retaining strict TLS certificate verification.
- [x] Test ordinary HTTP and public/private WebSocket traffic through the configured context; ensure proxy resources close when contexts close.
- [x] Validate the proxy descriptor as an exact loopback HTTP URL with a valid port and required credentials; reject malformed or lookalike endpoints and close them.
- [x] Run `npm run test:phase0-hardening`, `npm run test:asset-capture-ssrf`, and the relevant browser-pool and authentication-session suites.
- [x] Run syntax and whitespace checks and inspect the targeted implementation and test files.

**Verified result:** Phase 0 hardening 95/95, asset-capture SSRF 17/17, browser-pool 58/58, authentication-session 15/15. Closing the proxy during delayed DNS resolution opens no late HTTP or CONNECT upstream connection. The preview iframe's external script-driven navigation remains independently reproducible and is still an open zero-egress acceptance gate; `npm run test:preview-egress` documents the browser-only HTTP and WebRTC limitations. The unauthenticated loopback CONNECT listener remains a local-process isolation limitation.
