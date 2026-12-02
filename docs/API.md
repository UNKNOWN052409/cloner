# Cloner Platform API

The platform is a **headless backend** (its own UI was removed by design, G7.1).
All integration happens through `/api/*`, the WebSocket at `/ws`, and the
generated clones served under `/preview/:id`.

- Base URL: `http://<host>:4180` (port via `PORT`, default 4180)
- Auth: session tokens (Authorization: Bearer) — see [Authentication](#authentication)
- Versioned public surface: `/api/v1/*` (see [Public API v1](#public-api-v1))

## Authentication

Register, then login to obtain a session token. Every authenticated route
accepts `Authorization: Bearer <token>` (header-only — query tokens are
refused by design).

### Register

```bash
curl -s -X POST http://127.0.0.1:4180/api/auth/register \
  -H 'content-type: application/json' \
  -d '{"email":"dev@example.test","password":"correct-horse-battery"}'
```

Response: `{"ok":true,"userId":"…","email":"dev@example.test"}`

### Login

```bash
curl -s -X POST http://127.0.0.1:4180/api/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"dev@example.test","password":"correct-horse-battery"}'
```

Response: `{"ok":true,"token":"…","userId":"…","email":"…","expiresAt":"…"}`

### Who am I

```bash
curl -s http://127.0.0.1:4180/api/auth/me -H "Authorization: Bearer $TOKEN"
```

## Tasks

### Create a clone task (pipeline v2)

```bash
curl -s -X POST http://127.0.0.1:4180/api/tasks \
  -H 'content-type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"url":"https://example.com","pipeline":"v2","targetAuthorization":{"authorized":true,"scope":"full-site"}}'
```

Response: `{"id":"…","status":"queued","pipeline":"v2"}`

Every URL-capture submission must include `targetAuthorization.authorized: true`
and a scope of `full-site`, `single-page`, or `custom`. `custom` requires
path-based include or exclude instructions, such as `only /pricing and /docs;
exclude /blog`; the source URL must itself match the resulting scope. Pipeline
v1 currently supports `full-site` and `single-page`; `custom` requires pipeline
v2. Browser document navigations are checked against the attested origin and
scope before the request is sent; `single-page` permits same-path query/hash
states, while `custom` applies its route prefixes to navigation as well as
route discovery. The platform binds the acknowledgement to the parsed URL origin and records
its server timestamp and normalized route scope in task evidence (v2 manifests
use the `targetAttestation` field to avoid credential-key redaction rules). This is the
caller’s attestation; it does not independently verify site ownership. The same
fields are required by `POST /api/jobs/explore`.

When the engine establishes an authenticated source-site session, it checks
the login form action and every submitter-specific `formaction` before entering
credentials and requires each to match the attested origin. Fresh-login handoff
and restored saved sessions both keep HTTP requests, HTTPS tunnels, and
WebSocket connections restricted to that exact origin for the authenticated
exploration lifetime. Restored sessions use a dedicated browser context rather
than the warm browser pool, and saved localStorage is restored only from the
attested origin. These controls can omit third-party resources during
authenticated capture. Guarded source-capture contexts hide the WebRTC
peer-connection APIs before target scripts run. Authenticated contexts also
block service workers and disable QUIC. Cross-origin identity-provider login
flows are refused by this guarded path.

Caller-supplied cookies and local/session storage use the same dedicated,
exact-origin browser and network policy in both the v2 exploration pipeline
and the legacy CLI/platform clone path. Credentialed captures bypass the warm
browser pool, block service workers, and can omit third-party resources needed
by the source site.

The `cookies` field accepts a cookie array, a JSON string containing a cookie
array, or a Netscape `cookies.txt` export. The `storage` field is an object with
optional `ls` and `ss` maps for localStorage and sessionStorage values.
Cookie records require string names and values plus either a valid HTTP(S) `url`
or a domain; a missing domain-cookie path defaults to `/`. URL-scoped records retain that form during import;
Netscape `#HttpOnly_` entries retain their HttpOnly flag. Malformed records and
cookie exports are rejected with HTTP 400 before a task is queued.

The CLI requires an explicit acknowledgement for URL mode:

```bash
cloner https://example.com --authorized-target
```

### List tasks

```bash
curl -s http://127.0.0.1:4180/api/tasks -H "Authorization: Bearer $TOKEN"
```

### Task detail

```bash
curl -s http://127.0.0.1:4180/api/tasks/<taskId> -H "Authorization: Bearer $TOKEN"
```

### Delete a task

```bash
curl -s -X DELETE http://127.0.0.1:4180/api/tasks/<taskId> -H "Authorization: Bearer $TOKEN"
```

## Dashboard

```bash
curl -s http://127.0.0.1:4180/api/dashboard -H "Authorization: Bearer $TOKEN"
```

## Quotas (fair use, not billing)

```bash
curl -s http://127.0.0.1:4180/api/quota/usage -H "Authorization: Bearer $TOKEN"
```

## Credits (free platform)

Credits are granted FREE and unlimited. Claim more any time — the endpoint
never denies and never asks for payment.

```bash
curl -s -X POST http://127.0.0.1:4180/api/billing/checkout \
  -H 'content-type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"credits":100}'
```

## Onboarding

```bash
curl -s http://127.0.0.1:4180/api/onboarding -H "Authorization: Bearer $TOKEN"
curl -s -X POST http://127.0.0.1:4180/api/onboarding/steps/profile \
  -H 'content-type: application/json' -H "Authorization: Bearer $TOKEN" \
  -d '{"payload":{"fullName":"Dev"},"skip":false}'
curl -s -X POST http://127.0.0.1:4180/api/onboarding/complete -H "Authorization: Bearer $TOKEN"
```

## Templates

```bash
curl -s http://127.0.0.1:4180/api/templates
curl -s http://127.0.0.1:4180/api/templates?category=dashboard
```

## Versions

```bash
curl -s http://127.0.0.1:4180/api/versions/tasks/<taskId> -H "Authorization: Bearer $TOKEN"
```

## Activity

```bash
curl -s http://127.0.0.1:4180/api/activity -H "Authorization: Bearer $TOKEN"
curl -s http://127.0.0.1:4180/api/activity/unread -H "Authorization: Bearer $TOKEN"
```

## Plans

```bash
curl -s http://127.0.0.1:4180/api/plans/effective -H "Authorization: Bearer $TOKEN"
```

## Live-provider examples (SKIP marker)

The following examples require LIVE external services configured via env and
are skipped by the docs test (`test-docs-examples.mjs` treats the
`skip-live:` marker as "do not execute"):

```bash
# skip-live: requires GITHUB_PUBLISH_TOKEN — publishes a project to GitHub
curl -s -X POST http://127.0.0.1:4180/api/github/publish \
  -H 'content-type: application/json' -H "Authorization: Bearer $TOKEN" \
  -d '{"owner":"you","repo":"my-clone","dir":"artifacts/<jobId>-project"}'
```

## Error codes

| Code | Meaning |
| ---- | ------- |
| `UNAUTHENTICATED` | 401 — no/invalid session token |
| `NOT_FOUND` | 404 — resource missing or not owned by the caller |
| `VERSION_NOT_SUPPORTED` | 406 — requested API version not served (v1 only) |
| `QUOTA_EXCEEDED` | 402 — fair-use QUOTA denial (reason names the limit) |
| `GITHUB_TOKEN_MISSING` | 503 — GITHUB_PUBLISH_TOKEN env not set |
| `BILLING_PROVIDER_NOT_CONFIGURED` | 503 — no billing provider registered (free platform default) |
