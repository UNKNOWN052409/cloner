# Phase 0 Forensic Audit

Audit date: 2026-11-26 | Baseline revision: `6b13646` | Workspace: `D:\all project\cloner`

Method: read-only source, dependency, test, history, and runtime audit against a temporary Git-archive snapshot. The snapshot had no project credentials or generated user data. The working tree was left unchanged during baseline collection.

## Executive finding

The repository contains a substantial, actively integrated JavaScript platform, but it does not yet meet the master directive's Rust-first, production-verified target. Project A has a real browser-based exploration and reconstruction pipeline, UI, exports, and many targeted test scripts. The current evidence shows material security gaps, acceptance checks that can pass without proving behavior, incomplete production dependencies, and no Rust runtime. The production verdict is **not ready**.

This audit is a baseline, not a claim that every one of the directive's requirements has been fully traced. The current priority is Project A security and reconstruction. Project B, live monetization, provider-specific integrations, and production acceptance remain unverified or missing.

## Repository and runtime baseline

| Area | Evidence | Classification |
|---|---|---|
| Runtime language | The tracked application source is JavaScript/ES modules; no Rust or Go source or Cargo workspace exists. The source-to-Rust migration is therefore a major architectural task, not a completed migration. | REQUIRES_MIGRATION |
| Source footprint | The audit inventory counted 588 tracked files, about 181 JavaScript source modules and 205 tracked `.mjs` scripts. | VERIFIED |
| Build | `package.json` defines no build, lint, or type-check script. The platform is run directly through Node entry points. | PARTIALLY_IMPLEMENTED |
| Syntax | `node --check` across 379 JavaScript modules in the clean baseline snapshot found 0 syntax errors. | VERIFIED |
| Tests | 36 selected test scripts were executed independently in the clean snapshot: 26 exited 0 and 10 exited nonzero. This is not the full repository suite. | IMPLEMENTED_BUT_UNVERIFIED |
| Dependencies | The app uses Express, Playwright, BullMQ, PostgreSQL, Redis, and the Stitch SDK. The clean baseline had no PostgreSQL or Redis service. Dependency installation and vulnerability review remain separate work. | IMPLEMENTED_BUT_UNVERIFIED |
| Rust toolchain | Rust/Cargo are installed locally, but the repository has no Cargo manifest or Rust implementation. | REQUIRES_MIGRATION |

## Measured baseline

Measurements were collected from the isolated baseline snapshot on Windows, without PostgreSQL or Redis:

| Measure | Result | Limit |
|---|---:|---|
| Startup to listening | 1,302.75 ms | Database migrations were not ready. |
| `/healthz`, 60 sequential requests | p50 15.41 ms; p95 16.44 ms; p99 16.84 ms | Local process and loopback only. |
| Node process memory | RSS 141,144,064 bytes; heap used 68,788,880 bytes | Browser subprocess memory excluded. |
| Idle CPU | 0 ms across a 1,200.57 ms sample | Short idle interval. |
| `/healthz` | HTTP 200 | Liveness only. |
| `/readyz` | HTTP 503; DB and migrations unavailable; in-memory queue reachable | Correctly reports the missing dependency. |

No standardized end-to-end reconstruction latency, reference-to-clone visual score, production capacity, real-ad revenue, or full browser-process memory baseline was established. Those are explicitly unmeasured.

## Test outcomes

The 10 nonzero scripts in the 36-script selected run were:

| Script | Baseline outcome | Interpretation |
|---|---|---|
| `test-vision` | Failed | Required generated/ignored fixture assets were absent from the clean archive. |
| `test-font-fidelity` | Failed | Required generated font fixtures were absent from the clean archive. |
| `test-capacity-profile` | 33/34 checks | The test's 1 GB profile reported about 10 MB of headroom against a 400 MB expectation; this is a real capacity-target mismatch requiring profiling. |
| `test-context-export` | Failed | PostgreSQL was unavailable. |
| `test-ad-rendering` | Failed | PostgreSQL was unavailable. |
| `test-platform-ui-shell` | Failed | The test expects Playwright Chromium, which was not installed in the clean baseline environment. |
| `test-platform-ui-pages` | Failed | The test expects Playwright Chromium, which was not installed in the clean baseline environment. |
| `test-platform-ui-live` | Failed | The test expects Playwright Chromium, which was not installed in the clean baseline environment. |
| `test-security-hardening` | 72/73 checks | The failing canary assertion assumes `platform-data/` exists; the clean archive omits ignored runtime data. The failing assertion did not establish a path-escape regression. |
| `test-runtime-robustness` | Failed | Chromium, Firefox, and WebKit engines were unavailable in this environment. |

Several other scripts report `SKIP` while exiting successfully. A zero exit code alone is not proof that their skipped behavior works. The repository's default `npm test` runs only `test-vision` and `test-integration`, so it is not a comprehensive acceptance suite.

## Project A architecture

The current v2 path connects task submission, the queue, `runPipelineJob`, exploration, reconstruction, verification, and export. The older v1 `cloneUrl()` path remains reachable for compatibility. The architecture should be completed and verified in place; the audit found no evidence that a wholesale rewrite is necessary.

| Component | Evidence | Classification |
|---|---|---|
| Browser capture and network guard | Playwright capture and HTTP request-level SSRF checks exist in `src/browser.js` and `src/security/request-guard.js`. | IMPLEMENTED_BUT_UNVERIFIED |
| Website exploration | Route/state discovery, DOM/style capture, asset discovery, and artifact writing are integrated through `src/pipeline/exploration-pipeline.js`. | IMPLEMENTED_BUT_UNVERIFIED |
| Reconstruction | Component and page reconstruction feed the v2 job pipeline. Some checks accept empty or skipped evidence, so success does not consistently mean the generated site passed the required behavior. | WEAK_IMPLEMENTATION |
| Responsive analysis | V2 exploration performs bounded document scrolling on both axes and scans rendered nested elements for vertical and horizontal overflow before DOM capture. It records axis-specific distance, steps, completion, and cap status and restores the original document and nested scroll positions. Lazy resources within the shared time, step, scan, container, and distance bounds are captured before reconstruction; content beyond those bounds and zero-layout or CSS-hidden scrollers remain partial. | PARTIALLY_IMPLEMENTED |
| Verification | Visual and behavior tests exist, but `src/platform/verify.js` does not make all failed flow/behavior cases gating evidence. | WEAK_IMPLEMENTATION |
| Output technology | Generated output is browser-compatible HTML/CSS/JavaScript; this is appropriate for the cloned sites. | VERIFIED |

## Confirmed security findings

Two runtime probes used synthetic local fixtures in the isolated baseline:

1. **Preview script isolation — confirmed high risk.** `GET /preview/<task>/index.html` returned HTML without a Content Security Policy. The fixture script read the parent path, wrote into the parent window, and fetched `/healthz` from the platform origin. The route injects the picker and returns HTML in `src/platform/server.js:921-955`. Imported preview content must not share the control-plane origin's privileges.
2. **WebSocket SSRF guard — confirmed high risk.** A page connected to a private loopback WebSocket endpoint and exchanged a message. `guardPageWebSockets()` listens after the socket event and closes it too late (`src/security/request-guard.js:127-139`). The HTTP request guard does not intercept WebSocket handshakes.
3. **Artifact-path traversal boundary — confirmed by source tracing.** V1 task IDs are clamped in `src/platform/tasks.js:18-29`, while artifact path construction accepts raw IDs in `src/storage/artifact-lifecycle.js:54-75`. The artifact download route uses the unvalidated route ID in `src/platform/server.js:1070-1097`. This boundary needs its own validation even though task-store path checks exist.
4. **Export finalization can fail silently.** `src/platform/server.js:1424-1438` logs and suppresses `finalizeExportV2()` errors, then returns the export as successful. That finalizer records integrity and shreds sensitive files.
5. **Credential retention requires redesign.** Exploration persists authentication state in artifact directories and carries cookie/storage material in queue payloads (`src/pipeline/exploration-pipeline.js:168-187`, `src/queues/clone-queue.js:213`). Artifact replication can copy authentication material. Encryption, queue redaction, retention, and deletion guarantees remain unresolved.
6. **Tracked session captures are present.** Git tracks browser-cookie/session-storage capture files under `tmp-qa/`. Their values were not read, copied, or included in this report. Treat any still-live sessions as exposed and revoke them; cleanup must be separately reviewed because these are user/project files.
7. **Additional security/production issues.** Session validation does not currently reject disabled users (`src/auth/auth-service.js:42-51`); migration startup is not awaited (`src/platform/server.js:217`); and the production container health check targets `/` although the image omits `platform-ui/` (`docker-compose.prod.yml:103-105`, `Dockerfile`). These require dedicated fixes and tests.

## Other capability classification

| Capability | Current evidence | Classification |
|---|---|---|
| Authentication and user ownership | Session, API-key, task-owner, and organization code exists. Database-dependent paths were not fully verified in this baseline. | IMPLEMENTED_BUT_UNVERIFIED |
| Multi-tenant storage and retention | Organization-aware path and lifecycle code exists, but v2 jobs do not consistently write lifecycle metadata and sensitive data is still replicated. | WEAK_IMPLEMENTATION |
| Advertising | Provider and placement modules/tests exist. The baseline could not verify database-backed rendering, real network integrations, policy compliance, or revenue. | IMPLEMENTED_BUT_UNVERIFIED |
| Original design intelligence | No complete dual-mode design studio, screenshot/wireframe ingestion flow, or ten-layer design system was found. | MISSING / PARTIALLY_IMPLEMENTED |
| Gemini | Existing adapters support other model APIs; a native Gemini adapter was not found in the audited provider flow. | MISSING |
| Production distribution | Docker/Kubernetes files exist, but the production health-check mismatch and lack of a verified deployment prevent acceptance. | PARTIALLY_IMPLEMENTED |
| CI | No repository CI workflow was found in the audited inventory. | MISSING |

## Priority order

1. Isolate preview documents and prevent them from making control-plane requests.
2. Intercept and validate WebSocket connections before they reach a destination.
3. Validate artifact IDs at every route and at the storage path boundary.
4. Make export finalization failures visible to callers.
5. Fix the reconstruction acceptance conditions and preserve non-vacuous evidence.
6. Redesign credential handling across artifacts, queue payloads, replication, and retention.
7. Build an explicit migration matrix and migrate platform-owned backend modules incrementally to Rust with behavior parity.
8. Repair production packaging/readiness, then execute Project A production acceptance.

## Evidence record

Machine-readable baseline summaries and raw test logs were kept outside the repository in a temporary audit directory. The report above preserves the baseline revision, environment, exact top-level measurements, selected test outcome, and material limitations without copying credentials or runtime project data into Git. New verification for follow-up changes will be stored with the relevant implementation and test changes.

## Current follow-up — 2026-11-26

This section records changes made after the `6b13646` baseline. It does not revise the historical baseline results above.

| Baseline finding | Current change | Verification status |
|---|---|---|
| Preview HTML inherited the platform origin and could reach its APIs. | Platform and CLI dashboard previews now use an origin sandbox, disable script connection APIs and form submission, and set `nosniff`. Same-host resource directives are scoped to each preview's own URL prefix; the picker accepts messages only from its preview frame with the expected opaque origin. Both servers share the same write-Origin check, both WebSocket endpoints reject foreign origins, and the CLI dashboard defaults to loopback binding. | Browser and HTTP tests confirm opaque origin, parent read/write denial, blocked `fetch`, same-origin API image beacons, external image beacons, and form submission, plus working captured image/CSS/font resources. Script-driven frame navigation can still reach an external host in the tested Chromium build; full network isolation is not established. |
| The separate CLI dashboard preview had no sandbox and a sibling-prefix traversal check. | `src/server.js` now uses canonical path containment for preview, edit, and ask file access. A legacy preview route could previously read `output/run-secret/probe.txt` through a `run/../run-secret/` path because the target string still began with the selected run path. | A temporary isolated HTTP probe reproduced the leak (HTTP 200 and synthetic canary returned). The updated regression rejects preview, edit, and ask traversal and verifies CSP, MIME, Origin, WebSocket, and loopback behavior. |
| WebSocket SSRF protection closed sockets after the handshake. | Playwright `routeWebSocket` now checks scheme and the shared host policy before connecting, including fresh DNS resolution. Private targets are blocked; public literal targets and the explicit local-fixture opt-in pass. | Browser test observes zero connections to a private fixture, successful public-target routing through a stub, and a real local WebSocket only when explicit test opt-in is set. |
| Artifact routes could resolve unsafe identifiers. | Artifact storage functions reject unsafe organization/job path segments. Preview, artifact-read, blueprint-approval, export, and export-download routes reject malformed identifiers. | HTTP probes cover traversal on preview, artifact read, blueprint mutation, export mutation, and export download; all return 404. |
| Export finalization errors were swallowed and v2 export staging did not filter every sensitive filename. | V2 HTTP and queue paths share a fail-closed export/finalize helper. Credential-shaped entries are filtered before staging, integrity/shred failures propagate, and post-export cleanup removes `private/`, `auth/`, and `auth-sessions/`. | A real isolated v2 archive test verifies a non-empty ZIP, preserved site source, recorded digest, and credential cleanup. An injected finalizer failure rejects the export wrapper. |
| Security tests assumed ignored runtime directories existed in the checkout. | `test-security-hardening.mjs` now uses and cleans an OS-temporary data root by default, and has an npm script entry. | `npm run test:security-hardening` completed 73/73 checks. |

### Follow-up verification passes

1. **Implementation pass:** `node --check` on every touched JavaScript file and `git diff --check`.
2. **Adversarial pass:** `npm run test:security-hardening` (73/73) plus malicious-origin and traversal probes in `npm run test:phase0-hardening`.
3. **Integrated runtime pass:** `npm run test:phase0-hardening` (51/51), which boots the platform and CLI dashboard in temporary roots, exercises a browser, runs an actual v2 ZIP export, and checks credential cleanup and legacy preview/API boundaries.

Related regression suites also completed: `npm run test:security-hardening` (73/73), `node scripts/test-artifact-lifecycle.mjs` (54/54 assertions; three PostgreSQL checks skipped because PostgreSQL was unavailable), and `node scripts/test-worker-queue.mjs` (memory backend passed; BullMQ checks skipped because Redis was not configured). Syntax checks and `git diff --check` passed for the touched JavaScript.

The Codex separate-review command was attempted, but its repository-access runtime failed with `app runtime provisioning service is unavailable`; it returned no review findings and read or changed no repository files. The later `omc-reference` skill file was only a shim and its referenced full instructions were not installed in the searched skill/plugin directories, so no delegated reviewer was started. Manual adversarial review found the separate CLI-dashboard path and led to the additional fix above; an independent reviewer and production acceptance remain outstanding. The v2 implementation remains JavaScript; the Rust migration is not started. The production verdict remains **not ready**.

## Reconstruction acceptance audit — 2026-11-26

The next Project A gate was traced through the verifier, flow-matrix runner, behavior verifier, and their isolated browser fixtures. This is a source-and-fixture audit; no verifier behavior was changed in this pass.

| Finding | Evidence | Assessment |
|---|---|---|
| Flow and behavior failures do not affect the overall verification verdict. | `src/reconstruction/verify.js:223-235` catches flow-matrix and behavior-verifier exceptions into subreports. Lines 251-256 compute `report.passed` from only functional, optimization, and visual stages. Lines 317-327 attach flow totals and errors afterward; neither `flowMatrix.failed`, `flowMatrix.error`, nor `behaviorReport.ok` participates in the verdict. | CONFIRMED ACCEPTANCE GAP |
| Flow-matrix errors are omitted from the on-disk matrix report. | `src/reconstruction/verify-flows.js:389-410` stores the caught error on the returned object, but `finish()` serializes only `flows`, `bugs`, and an optional `note`. A failed matrix can therefore leave an empty-looking report without its execution error. | CONFIRMED REPORTING GAP |
| Functional stage can pass with no recorded trigger evidence, and one exhaustive interaction check is deliberately skipped. | `src/reconstruction/verify-visual2.js:151-155` treats an exhaustive-test import failure as a skipped neutral check. The comment identifies an import path that was intentionally left unreachable. Lines 163-168 allow an empty trigger sample to pass the recorded-interaction threshold. | CONFIRMED EVIDENCE LIMITATION |
| The existing flow fixture produces real failed cases, but tests only the subreport. | `node scripts/test-flow-matrix.mjs` passed 17 assertions and generated 2 flows / 16 cases with 15 passes, 1 failing accessibility case, and 1 bug. The test does not call `verifyTask()` or assert that this failure changes the overall job verdict. | SUBSYSTEM VERIFIED; PIPELINE GATE UNVERIFIED |
| The existing behavior fixture verifies positive and honest-absence cases, but does not exercise overall-verdict integration. | `node scripts/test-behavior-store.mjs` passed 12 assertions, including the behavior runner's internal `ok=true` case and missing-contract skip. | SUBSYSTEM VERIFIED; PIPELINE GATE UNVERIFIED |

The next reconstruction fix should make the final status and report agree with the required evidence: recorded flow failures and behavior-contract failures must not be hidden by three unrelated passing stages; execution errors must survive serialization; and absent interaction evidence must be reported as a limitation rather than silently treated as demonstrated functionality. The acceptance policy must retain an honest path for sites with no observed interactions and must not invent behavior.

Production acceptance remains unverified. These fixture runs used local generated pages and do not establish reference-site fidelity, responsive coverage, or production behavior.

The initial preview policy allowed external image, stylesheet, and font resources. The current policy limits those resource types to the preview's own path plus data/blob sources, preserving captured local assets while blocking tested external and unrelated same-origin image beacons. This closes the tested subresource channels, but it does not establish full network isolation: a script in the sandbox can navigate its own frame to an external URL. A Chromium probe confirmed the request reached a local external fixture even with `navigate-to 'self'`; the tested browser did not enforce that directive for this navigation.

### Preview resource-policy follow-up — 2026-11-26

The shared policy builder now scopes script, stylesheet, image, font, media, frame, worker, and manifest resources to the current `/preview/<id>/` path. This replaces broad `'self'` sources, which had allowed an untrusted preview to send a same-origin image request to unrelated control-plane paths. Platform and CLI routes use the same builder; only the preview identifier differs.

| Check | Result |
|---|---|
| `npm run test:phase0-hardening` | 63/63 passed. Chromium confirmed that same-origin API and external image beacons, external stylesheets, scripts, and fonts were blocked, while captured local image, stylesheet, and font assets loaded. The legacy CLI preview also loaded its local image and stylesheet. |
| Navigation residual probe in the same suite | Confirmed an inline script can navigate its sandboxed frame to an external local fixture, which received the request. This remains an open egress path. |
| Syntax and whitespace | `node --check` passed for the changed JavaScript; `git diff --check` passed with only existing CRLF normalization notices. |

This policy narrows subresource requests; it does not stop script-initiated navigations or provide browser/network-level isolation. Preserve that limitation in any security or production acceptance claim.

### Reconstruction acceptance remediation — 2026-11-26

The overall verifier now includes flow-matrix and required v2 behavior evidence in its acceptance result. A failed replay or behavior assertion blocks `passed`; missing matrices, empty matrices, execution/report-write errors, pending cases, missing behavior contracts, and skipped assertions remain visible as limitations and cannot produce a full pass. Stage checks explicitly marked skipped or `ok: null` also prevent a full acceptance pass, including the still-unavailable exhaustive click-everywhere check.

Behavior verification now distinguishes an empty visual-only contract from a store contract that should run, reports uncaught page errors and skipped/missing action coverage, and finds owned actions across generated top-level HTML pages instead of checking only `index.html`. Flow-matrix serialization preserves execution errors and the empty-matrix explanation. After a visual/functional repair mutates the clone, the next verification round reruns interaction evidence against the modified files. The pipeline response and job registry carry the acceptance detail.

Focused evidence:

| Check | Result |
|---|---|
| `npm run test:verification-acceptance` | 15/15 passed, including failed, pending, missing, skipped, and serialization cases |
| `npm run test:flow-matrix` | 18/18 passed; real fixture produced 2 flows, 16 cases, 15 passes, 1 accessibility failure, and acceptance correctly failed |
| `node scripts/test-behavior-store.mjs` | 16/16 passed, including missing action coverage, an action on a secondary page, and the visual-only empty contract |
| `node --check` on the touched verifier, queue, and test modules | Passed |
| `git diff --check` | Passed; Git reported line-ending normalization notices only |

This verifies the acceptance policy and its connection to the real flow-matrix runner, but a full `verifyTask()` run against reconstructed artifacts was not executed at that checkpoint. A later synthetic two-route fixture measures all six page/viewport combinations. The exhaustive interaction module was still unreachable at that checkpoint; the follow-up below records the import repair and its focused tests. Reference-site and production visual acceptance remain open. Project A acceptance remains **not met**.

## Additional security and deployment revalidation — 2026-11-26

| Finding | Current source evidence | Current verification |
|---|---|---|
| Disabled accounts' existing sessions remained valid. | Login rejects non-active accounts. `validateSession()` selects `u.status` and now passes the joined row through `sessionFromJoinedRow()`, which rejects every status other than `active`. | The policy test was run red before the fix: a disabled row incorrectly returned a session. `npm run test:auth-service-session-policy` now passes for active, disabled, suspended, and missing rows. Database-backed route behavior remains unverified because PostgreSQL is unavailable in this audit environment. |
| API startup did not await the in-process migration promise. | `startPlatform()` now awaits `migrate()` before building/listening; failure is logged and `/readyz` remains unhealthy until DB and migration checks pass. | `npm run test:startup-readiness` passed with PostgreSQL deliberately pointed at closed loopback port 1; it verified the ordering and observed `/healthz` 200 plus `/readyz` 503. Fresh-database container startup remains unverified. |
| Production container health check probed the intentionally absent root UI. | `Dockerfile` documents that the runtime image omits the UI. `docker-compose.prod.yml` now probes `/readyz`; `scripts/test-deployment.mjs` checks liveness and readiness separately and retains the packaged-image root 404 assertion. | The startup readiness fixture verifies the readiness endpoint and Compose path. Docker image build/healthcheck execution remains unverified. |
| BullMQ persisted authentication material as readable job JSON. | `src/security/credential-envelope.js` seals `username`, `password`, `cookies`, and `storage` with AES-256-GCM, a fresh IV, and job-id-bound authentication. Producers fail closed without a valid shared key; workers reject legacy plaintext, malformed, tampered, or wrong-context jobs as unrecoverable. Dead-letter redaction removes encrypted envelopes and plaintext fields. Production config validation, Compose, `.env.example`, and the Kubernetes Secret template now carry the shared key. | `npm run test:credential-envelope` passed 17 checks, including a local producer-to-worker execution path, no plaintext in serialized job data, tamper rejection, dead-letter redaction, and no-key fail-closed behavior. Real Redis persistence remains unverified. |
| Regional artifact replication copied whole job directories, including authentication state. | `src/storage/artifact-replication.js` now excludes root `auth/`, `auth-sessions/`, and `private/` trees, filename-sensitive entries at every depth, and symlinks. It builds and verifies a filtered staging tree before replacing the replica, so older replicas cannot retain stale files. The shared filename policy keeps ordinary nested site routes such as `pages/auth/` eligible. | `npm run test:replication-credential-exclusion` first reproduced the leak, then passed 3 checks for clean replication, symlink exclusion, stale-file replacement, and preserving the origin. Real regional storage was not exercised. |

The deployment test was not executed during this revalidation because its script may start the development PostgreSQL container and create/drop a throwaway database. No live database, container, or user runtime data was changed.

### BullMQ credential envelope — 2026-11-26

The queue serialization boundary now protects the four credential-bearing payload fields with AES-256-GCM. A fresh 96-bit IV is generated per job; the authentication context includes the stable BullMQ job id, preventing an envelope from being moved to a different job. The shared key must encode exactly 32 bytes as canonical base64 or 64-character hex and is supplied through `CLONER_CREDENTIAL_ENCRYPTION_KEY`. Production API and worker validation require it. Missing or invalid keys prevent credential-bearing jobs from being enqueued; workers reject plaintext legacy jobs and invalid envelopes without including their values in errors.

The in-process queue remains in memory and does not serialize to Redis. BullMQ dead-letter copies strip the envelope entirely, so an operator must provide credentials again for replay. The local integration test exercises the actual producer and worker code through injected transport hooks; it does not establish behavior against a live Redis server. At the time of this initial queue-hardening checkpoint, authentication state under artifact directories and v1 task credential files were still plaintext. Key rotation requires draining or otherwise accounting for pending jobs encrypted under the previous key.

`npm run test:credential-envelope` passed 17 checks. The suite verifies key format and production requirements, round-trip restoration, no plaintext in serialized job data, context binding, wrong-key and tamper rejection, legacy-job rejection, dead-letter redaction, and producer fail-closed behavior. Project A acceptance and the overall production verdict remain **not met / not ready**.

Regional replication now applies the export filename policy before copying, excludes the artifact-root runtime authentication directories, and skips symlinks. It writes into a filtered staging directory, checks the landed files against the source manifest, and replaces the previous replica only after that check succeeds. This avoids copying secrets into replicas and removes stale files from replicas on refresh. The isolated regression verified that the origin still contains its source session fixture while the new replica does not, a legitimate nested `/auth/` site route remains, and a refresh removes pre-existing sensitive files. NFS/remote-region behavior and process-crash recovery of temporary staging folders remain unverified.

`npm run test:replication-credential-exclusion` passed 3 checks. The broader replication suite was not run because it can write test records to a configured PostgreSQL service; no database or remote replica was touched.

### Origin credential files and session reuse — 2026-11-26

The origin-side persistence gap is now partly closed. `src/security/credential-file.js` wraps Playwright storage state, sessionStorage sidecars, and v1 task cookies/storage in the existing AES-256-GCM envelope with a distinct file scope and purpose-bound authentication context. New files use owner-only POSIX directory/file modes. On Windows, credential directories now disable inherited ACLs and allow the current process identity, Local System, and Built-in Administrators; files inherit that directory ACL. Authenticated exploration keeps Playwright state in memory for the active context and persists only encrypted copies. V1 task execution decrypts task credentials in memory and rewrites recognized legacy plaintext task files in encrypted form before use. Queue credential behavior and its AAD format remain unchanged.

Session reuse now accepts inputs only when their resolved real paths remain under the configured artifact root, preventing a path value from reading an arbitrary host file or following a symlink outside that root. Explicit legacy session files under that root can still be imported as plaintext and are copied into the new job as encrypted files; the original source is not modified. The encrypted `storageStatePath` returned by `authenticateSession()` is no longer a Playwright-readable path. Callers use the returned in-memory `storageState` object instead.

`npm run test:credential-files` passes 12 checks, including a Windows ACL snapshot that deliberately starts from a parent granting `Everyone` read access and confirms that the synthetic credential directory and file contain only the intended allowlist, plus encryption, wrong-key/purpose/tamper rejection, explicit legacy import, path containment, missing-key fail-closed behavior, and task-file round-trip. `npm run test:auth-session` passed 15/15 offline fixture checks after the ACL change, including successful reuse from in-memory state and encrypted persisted state. `npm run test:credential-envelope` passed all 17 queue checks. Production API/worker identity compatibility, production key rollout, and cleanup/retention of pre-existing plaintext artifacts remain unverified. A valid `CLONER_CREDENTIAL_ENCRYPTION_KEY` is now needed for any new credential-bearing file writes.

### Windows credential-directory ACL hardening — 2026-11-26

The prior Windows behavior inherited whatever access-control entries happened to exist on the parent directory. Credential writes now remove inherited entries from their dedicated directory and explicitly grant full control to the current process SID, Local System, and Built-in Administrators. The writer fails closed if it cannot resolve the process SID or apply the DACL; files inherit the secured directory ACL. POSIX modes remain unchanged.

`npm run test:credential-files` passed 12/12 on this Windows host. The test creates only synthetic encrypted data in an OS-temporary directory, gives its parent an explicit broad `Everyone` read ACE, and inspects directory/file DACL snapshots through `icacls`. This verifies the local Windows implementation removes inherited access; separate API/worker Windows identities and production ACL policy remain unverified.

### Responsive visual identity and evidence gate — 2026-11-26

The all-route visual verifier now requires explicit element-identity evidence. Generated clone elements are paired to source records by their emitted `.cx-N` index even when DOM order shifts. Responsive source captures do not carry the primary DOM index, so the verifier resolves their index only from a unique tag/class signature or a unique matching text value against the primary DOM. If candidates remain duplicated, the comparison records the ambiguity and fails identity acceptance; missing identity evidence also fails closed. Ambiguity reports contain indices, tags, classes, and candidate indices, not page text.

The responsive rule analyzer also distinguishes otherwise-colliding classless elements using a SHA-256 digest of their normalized text, ID, or test ID. This keeps repeated `p`/`h3` elements from collapsing to the same `tag.` key without copying page text into generated keys or reports. The measured overview paragraph now receives its evidence-derived `width: 100%` rule.

| Fresh synthetic check | Result |
|---|---|
| `npm run test:visual-fidelity` | 39/39 passed; generated source indices pair correctly, distinct classless elements pair by unique text, and repeated identical elements are reported ambiguous. |
| Autonomous repair suite, run by `test:visual-fidelity` | 30/30 passed. |
| `node scripts/test-responsive-reconstruction.mjs` | 77/77 passed across two fixture routes and desktop/tablet/mobile behavior. |
| Multi-page visual measurement in that fixture | 6/6 comparisons measured; all 6 have zero ambiguous identities and matching screenshot dimensions. Pixel difference is 2.31–5.66%. |
| Geometry acceptance in that fixture | All 6 comparisons still fail: mismatch counts range from 14/17 to 21/31 paired elements, with the largest remaining delta 284 px. These are reported as geometry failures; thresholds were not relaxed. |

The text-stable identity probe first reproduced the missing responsive rule: multiple classless paragraphs shared `p.` and were marked ambiguous, so no paragraph width rule was emitted. The new focused inference check passes and the largest synthetic overview-paragraph width errors disappear. Other geometry differences remain, including header navigation offsets, content/card sizing, and page height. This fixture is intentionally not recorded as visual acceptance. It establishes behavior only for the generated local pages; real-site accuracy, cross-browser rendering, and production verification remain outstanding.

The visual comparison gate rejects ambiguous element correspondence and rejects reports without measured identity evidence. Screenshot similarity remains a separate metric: the low pixel-difference values do not override the failing geometry measurements. Project A acceptance remains **not met**, and the production verdict remains **not ready**.

### Measured layout and responsive corrections — 2026-11-26

This fresh synthetic run supersedes the earlier fixture result above, where all six comparisons failed geometry. The visual gate and its thresholds were unchanged.

The remaining drift had four measured causes:

| Cause | Evidence | Correction |
|---|---|---|
| Flex orientation and gaps were lost. | The captured header had `flex-direction: row` and an 18px gap, but y-alignment heuristics classified it as vertical and generated no gap. The two-child page body could not meet the old orientation threshold and lost its 24px gap. | `analyzeLayout()` now trusts captured flex direction and axis-specific computed gaps before using geometry as a fallback. |
| Flex-item sizing constraints were omitted. | The source main column computed to `flex: 1 1 0%` and `min-width: 0`; the clone used the default flex basis and min-width, producing a 284px tablet width error on the secondary route. | DOM capture records non-default flex and flex/grid-item min-width; component CSS emits validated values. |
| Desktop rectangle dimensions were forced onto flowing content. | Main/card descendants retained fixed heights and normal-flow blocks retained desktop widths, so text could not wrap at narrower parent widths. At tablet the secondary route's cards rendered 36px too short. | Static content-flow boxes now use natural dimensions. Measured widths remain for flex/grid items and replaced media; empty decorative boxes retain measured dimensions. |
| Text was truncated before reconstruction. | A 103-character source paragraph was serialized as 60 characters, accounting for the remaining 18–36px content-height mismatch after the first geometry repairs. | Text capture is bounded at 2,000 characters per element and 512 KiB per page. Responsive identity capture retains the same prefix needed to resolve generated element indices. |

The extractor also records computed min-height. A viewport-relative rule is emitted only when at least two different viewport heights produce a stable ratio across every observed capture. The fixture measured 648/900, 737.28/1024, and 607.68/844, yielding 72vh. Pixel minimums with inconsistent ratios do not produce viewport units. Responsive rules without a stable generated selector are omitted and reported as unmatched.

Fresh evidence:

| Check | Result |
|---|---|
| `node scripts/test-responsive-reconstruction.mjs` | 101 passed, 0 failed; two routes exercised at desktop, tablet, and mobile, including evidence-derived natural-height behavior. |
| Integrated visual acceptance | 6/6 page/viewport comparisons passed with identity measured and zero ambiguous pairs. Pixel differences were 0.08–1.69%; the one geometry outlier per capture was at most 4px. |
| Browser geometry | Desktop toggle/nav x positions match at 262/1008; tablet secondary content matches at x=308, width=436, height=331; mobile paragraph text, content height (403px), and card heights (253px each) match. Page-body heights match at 648px desktop, 737px tablet, and 608px mobile. |
| `npm run test:visual-fidelity` | 39 passed; autonomous repair suite 30 passed. |
| `node scripts/test-layout-fidelity-fixes.mjs` | All 9 extractor/generator layout assertions passed. |
| `npm run test:recon-intelligence` | 71 passed; the real PostgreSQL subsection skipped because the local PostgreSQL service was unavailable. |
| `npm run test:verification-acceptance` | 19 passed, including missing, failed, pending, and complete visual evidence cases. |
| `npm run test:reconstruction` | All three suites passed: reconstruction 12/12, component evidence/understanding 79/79, and workspace reconstruction 82/82, including clone interaction parity. |
| Syntax and whitespace checks | Passed for the changed JavaScript; `git diff --check` reported only the repository's CRLF normalization notices. |

These results validate a local synthetic fixture and the specified reconstruction paths. They do not establish fidelity on authorized reference sites, cross-browser stability, or production deployment. Project A remains **not met** and production remains **not ready** pending those checks and the outstanding security, retention, Rust migration, and deployment work.

### Credential key rotation support — 2026-11-26

The single-key envelope boundary could not read a pending BullMQ job or protected file after the active key changed. Rotation now keeps `CLONER_CREDENTIAL_ENCRYPTION_KEY` as the only write key and accepts an optional `CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS` list for decryption. The list is comma-separated, limited to four unique 32-byte keys, and validated as secret configuration for both API and worker processes. Decryption tries the active key first, then the bounded previous-key list; AES-256-GCM, fresh IVs, purpose/job AAD, plaintext rejection, and generic authentication errors remain unchanged.

Task-owned private credential files already pass through a read-then-atomic-write migration path, so a successful load with an old key rewraps that file under the current active key. Generic artifact/import reads remain read-only, preventing rotation from modifying a user-supplied source file. Pending queue jobs retain their existing ciphertext and continue to require their previous key until processed or expired. Operators must keep each old key configured for the full pending-job and encrypted-artifact retention horizon, then remove it from the previous-key list. No live deployment key was changed.

The rotation procedure and implementation steps are recorded in [the saved plan](superpowers/plans/2026-11-26-credential-key-rotation.md).

| Check | Result |
|---|---|
| `node scripts/test-credential-envelope.mjs` | 21 checks passed, including active/previous key selection, removal behavior, malformed/duplicate/over-limit lists, production validation, pending BullMQ job decryption, and tamper rejection. |
| `node scripts/test-credential-files.mjs` | 11 checks passed; imported old-key files decrypt without mutation, and platform-owned task files are rewrapped and then open with only the active key. |
| `npm run test:k8s` | 229 passed, 0 failed; live-cluster validation skipped because the Kubernetes API was unreachable. Secret-template coverage and API/worker env assembly passed. |
| `git diff --check` and syntax checks | Passed; the checkout emitted only its existing CRLF normalization notices. |

Live Redis persistence, a production secret rollout, Docker image execution, and API/worker identity compatibility remain unverified. Synthetic Windows DACL enforcement is covered by the credential-file test. This adds an operational rotation window; it does not provide a KMS/HSM, automatically migrate every retained artifact, or replace retention and key-compromise response procedures.

### Asset-capture SSRF boundary — 2026-11-26

The browser request guard was attached to the exploration `BrowserContext`, but `src/pipeline/asset-capture.js` issued secondary requests through `page.request.get()`. A focused Playwright probe confirmed that API requests do not pass through `BrowserContext.route()`. A second end-to-end probe called `captureAssets()` against a synthetic loopback image endpoint with `CLONER_ALLOW_PRIVATE_TARGETS` unset; the server received one request and the private response was persisted as one asset.

Asset capture now calls the shared `validatePublicUrl()` policy before every stored-resource fetch, disables Playwright's automatic redirect following, and validates each redirect target before issuing the next request. The same path protects font URLs extracted from untrusted CSS. Local synthetic tests confirm that private targets are blocked by default, explicit private-target opt-in still captures fixtures, valid local CSS/font capture remains available under that opt-in, and a redirect to a private destination is rejected before its request.

| Check | Result |
|---|---|
| `npm run test:asset-capture-ssrf` | 9/9 passed, including the previously reproducing loopback fetch, CSS-discovered font requests, redirect validation, and explicit opt-in behavior. |
| Direct production-policy probe | Before the fix: 1 loopback request and 1 captured asset. After the fix: 0 loopback requests and 0 captured assets. |
| `node scripts/test-exploration.mjs` | 16/16 passed. |
| `node scripts/test-exploration-fixtures.mjs` | 76/76 passed after the widgets assertion was corrected to check the `in-url` contract and require DOM plus screenshot evidence for “Options menu” and “Open preferences.” The latest graph also had evidence for both tab states; two extra-pass tab clicks still logged non-fatal timeouts. |
| `npm run test:phase0-hardening` | 51/51 passed, including preview sandbox resource behavior and the existing request-guard regressions. |

At this checkpoint, DNS validation did not pin the resolved address to the connection, and `APIRequestContext` buffered response bodies before the 8 MiB check. Those ingestion risks were closed in the pinned-streaming follow-up below. The preview's own script-driven navigation egress remains a separate open isolation limitation.

### Pinned streaming asset transport — 2026-11-26

Asset refetching now uses a dedicated Node HTTP(S) transport. It supplies only the addresses returned by `validatePublicUrl()` to the socket lookup callback, and every redirect is resolved and checked again before connecting. This closes the validation-to-connect DNS rebinding window for the `captureAssets()` path. Responses are streamed through separate compressed and decoded 8 MiB limits; a declared oversized body is rejected at headers, chunked bodies stop at the stream limit, and each request has a 15-second total deadline. Persisted assets also share a 256 MiB per-site ceiling.

The transport preserves browser-context cookies and the browser user agent. Host-only response cookies remain host-only; a cookie whose explicit path cannot be represented without widening its domain is skipped. The implementation follows the current browser context's `ignoreHTTPSErrors` setting. External proxy behavior and production-origin compatibility were not exercised.

| Check | Result |
|---|---|
| `npm run test:asset-capture-ssrf` | 17/17 passed. A synthetic hostname was connected to the exact validator-provided loopback address; tests also cover browser-context cookies/user agent, per-hop redirect validation, zero body transfer for an oversized declared length, early chunked cutoff, gzip expansion beyond the decoded cap, and the total stored-byte budget. |
| `npm run test:exploration` | 16/16 smoke checks and 76/76 checks across four exploration fixtures passed after the transport change. The widget fixture logged two click timeouts, but both required interaction states had DOM and screenshot evidence. |
| `npm run test:phase0-hardening` | 63/63 passed. PostgreSQL was unavailable at `127.0.0.1:5433`; the integration used its configured memory queue and did not establish database-backed readiness. |
| Syntax and whitespace checks | `node --check` passed for the transport, asset capture, and SSRF regression script. `git diff --check` reported no whitespace errors; it printed existing CRLF normalization notices for other working-tree files. |

The transfer tests run against local fixtures and do not establish public-site fidelity, proxy support, or production deployment readiness. This fix does not resolve the separately recorded preview-frame navigation egress issue.

### Managed retention for pipeline artifacts — 2026-11-26

The queue pipeline wrote authenticated exploration state under `artifacts/<jobId>/auth/` and `auth-sessions/`, while the default lifecycle sweep intentionally skipped all legacy-layout directories. Successful exports already shred those files, but an interrupted or failed job could leave encrypted session material without an automatic expiry.

New pipeline-created legacy-layout jobs now receive a lifecycle header before browser exploration begins. The default retention window is the guarded `RETENTION_DAYS` value (15 days when unset); the existing hourly sweep expires only directories carrying the explicit `managedLegacy` marker. Unmarked legacy artifacts remain gated behind the existing `allowLegacy` opt-in. This also gives jobs interrupted before their final manifest write enough metadata to be discovered by the sweep. Export finalization continues to shred credentials immediately after a successful package.

| Check | Result |
|---|---|
| `node scripts/test-artifact-lifecycle.mjs` | 56/56 passed; default sweep removed an expired marked legacy job and its synthetic session file while preserving an expired unmarked legacy directory. Three PostgreSQL checks skipped because PostgreSQL was unavailable at `127.0.0.1:5433`. |
| `npm run test:managed-artifact-lifecycle` | 4/4 passed against a real one-route exploration in an OS-temporary root. It verified the persisted lifecycle header, configured one-day expiry, automatic deletion of the job/session file, and preservation of unmanaged legacy evidence. |
| `npm run test:worker-infra` B8/B9 | Worker-processor checks passed through `startCloneWorker` and the mock BullMQ transport. B8 verified `sweeping`/`swept` progress, successful status mapping, deletion of expired managed data, and preservation of expired unmanaged legacy data. B9 injected a rename failure and verified `completed_with_limitations`, `passed:false`, one reported error, and preservation of the failed artifact. All eight live-Redis checks were skipped because Redis was unreachable. |
| Syntax and package checks | Changed JavaScript passed `node --check`; `package.json` parsed successfully. |

This closes indefinite retention for newly created legacy-layout pipeline jobs when the scheduled sweep runs. Mock-transport worker coverage verifies both successful and partial-failure reporting, but live BullMQ/Redis execution remains unverified. It does not migrate existing unmarked artifacts, establish owner/org-scoped retention, or verify database-backed deletion records. Production identity and key-management acceptance also remain open.

### Exhaustive interaction checker and offline boundary — 2026-11-27

The functional verifier pointed to a missing sibling module even though the checker lives under `src/platform/`. Its old state signature also treated page-body length changes as successful interaction evidence, which was vulnerable to unrelated dynamic content. The verifier now imports the actual module and writes its result under the generated clone's `_reference/exhaustive-test.json`. The checker compares accessible control state, stable semantic regions, form values, and selected/open classes; it records unexplored and external links as explicit skips, leaves route transitions to the flow matrix, follows the exploration risk policy for destructive actions, and fails when no safe actionable interactions were measured.

Because generated HTML and its scripts are untrusted, the check runs offline. Browser-context routing blocks external HTTP(S) requests in every page, including popups. Context WebSocket routing closes socket attempts before connection. File requests are allowed only after resolving real paths under the generated clone root; an adjacent-file fixture verifies that a sibling HTML file cannot be opened.

| Check | Result |
|---|---|
| `npm run test:exhaustive-interactions` | 11/11 passed in Chromium: semantic interaction changes, inert control reporting, destructive-action skipping, HTTP beacon and popup blocking, WebSocket blocking, adjacent-file blocking, and explicit link skip handling. |
| `npm run test:state-navigation` | 4/4 passed: successful transitions wire unique controls; failed transitions, ambiguous labels, and replay-owned controls do not gain duplicate behavior. |
| `npm run test:verification-acceptance` | 19/19 passed; real flow and stage failures remain acceptance blockers. |
| `npm run test:flow-matrix` | 18/18 passed; the fixture still contains 15 passing and one failing case, and that real failure blocks acceptance. |
| `node scripts/test-behavior-store.mjs` | 16/16 passed. |
| `node scripts/test-spa-depth.mjs` | At this checkpoint, 47/47 harness assertions passed. Chromium verified Overview, Positions, and History navigate to their captured local state pages; “Flatten book” was skipped by the shared risk policy. Captured image alternatives survive generation. The fixture still lacked multi-viewport acceptance evidence at this checkpoint; see the later responsive SPA state-coverage follow-up. |
| `npm run test:reconstruction` | All three constituent suites exited successfully. Website-understanding and dockable-workspace suites passed their route, evidence, generated behavior, and browser parity assertions. |
| `node scripts/test-responsive-reconstruction.mjs` | 103/103 passed across two routes and desktop/tablet/mobile. Per-viewport evidence releases a captured flex/grid height only when the element grows monotonically at narrower widths; the generated rule uses a breakpoint bracketed by observed widths. Mobile content/cards and tablet secondary-route card heights match the original fixture. |
| `node scripts/test-layout-fidelity-fixes.mjs` | 10/10 passed for extracted layout properties, including letter spacing, fixed/absolute positioning, flex-wrap/text alignment, measured flex-container height, and natural block sizing. |
| `node scripts/test-skill-integration.mjs` | 71/71 harness checks passed. Clean desktop clone section gate passed at 99.43% pixel similarity; spec-faithful CSS reached 99.44%. The 390px mobile gate passed at 98.78%, and both viewport gates pass together. |
| `npm run test:visual-fidelity` | Visual comparison 39/39 and autonomous repair 30/30 passed. Typography refinement preserves captured letter spacing and improves the fixture similarity from 99.3% to 99.87%; unrelated geometry/color/missing-element defects remain reported. |
| `npm run test:verification-acceptance` | 19/19 passed; missing viewport coverage, measured mismatches, failed flows, execution errors, and incomplete evidence continue to block acceptance. |

The same integration evidence led to reconstruction fixes. DOM extraction now retains captured `alt` values, component analysis carries them forward, and both renderers emit them, including the evidence-derived “captured canvas” label. The pipeline maps only successful in-URL graph transitions to a unique interactive control with a matching label, adds a local-navigation runtime, and leaves ambiguous or replay-owned controls unwired. The offline checker re-enumerates after local state-page navigation so it tests live controls rather than stale DOM handles.

The visual skill-integration run exposed a lost-height defect: the generator omitted captured height from all normal-flow containers, collapsing a measured 80px flex header and shifting later sections. The generator now retains captured height for flex/grid containers. When multi-viewport evidence shows monotonic growth at narrower widths, responsive inference emits `height:auto` only at the derived breakpoint; ordinary block flow remains naturally sized. A subsequent mobile run exposed two more concrete causes: blanket `width:100%` on normal-flow blocks exceeded the viewport when captured margins were present, and the DOM extractor omitted captured `letter-spacing`, changing title wrapping. Responsive inference now uses `width:auto` for margin-bearing normal-flow elements while retaining full width for replaced and flex/grid items; the extractor preserves letter spacing so the existing typography refinement emits the measured value. Regression checks verify both cases.

This closes the always-skipped-check blind spot and prevents the verifier from using its browser as a network or adjacent-file reader. The skill-integration clone passes its desktop and mobile section gates, and the two-route synthetic responsive fixture passes all six visual comparisons with resolved element identities. At this checkpoint, the SPA fixture did not yet provide valid multi-viewport acceptance evidence; the later responsive SPA state-coverage follow-up records closure of that fixture gap. Reference-site fidelity, production browser behavior, and the wider production/security gates remain unverified; Project A acceptance remains **not met**.

### Preview navigation referrer mitigation — 2026-11-27

The platform and legacy preview routes now send `Referrer-Policy: no-referrer`. A real Chromium probe confirms that script-driven navigation still reaches the external fixture server, while the request carries no `Referer` header. The dashboard's `target="_blank"` preview link now sets `rel="noopener noreferrer"`, preventing the opened clone from controlling the dashboard tab through `window.opener`. These mitigations do not block a clone from navigating its own frame or encoding data directly into its destination URL, so network egress remains an open security limitation.

An isolated Chromium probe also reported `navigate-to` as an unrecognized CSP directive, so it cannot be relied on to close this gap in the tested browser. `npm run test:phase0-hardening` passes 67/67, including the outbound request, absent-referrer, and opener-isolation checks. PostgreSQL remains unavailable at `127.0.0.1:5433` for this isolated suite; it uses the configured memory queue and does not establish database-backed readiness.

### Responsive mobile-gate closure — 2026-11-27

The earlier skill-integration mobile comparison failed because normal-flow title and section elements had a captured 24px left margin but received `width:100%`; the generated boxes therefore extended 24px beyond their available content width. The title also lost its captured `letter-spacing:2px` because the DOM extractor did not include that computed style. The first issue shortened the title by one line at 390px and shifted the hero, cards, and footer by 55px; the second kept the clone's heading metrics from matching the source.

Responsive inference now emits `width:auto` for fluid normal-flow boxes so their captured margins remain inside the available width. Replaced elements and flex/grid items retain explicit full-width behavior. DOM extraction now preserves computed letter spacing, which allows the existing typography refinement to restore the measured value. The fixes are covered by focused margin-aware width, flex-item width, extraction, and generated-CSS checks.

| Check | Result |
|---|---|
| `node scripts/test-skill-integration.mjs` | 71/71 passed. The real clone's desktop section gate passed at 99.43%, the 390px mobile gate passed at 98.78%, and both gates passed together. The spec-faithful comparison reached 99.44%. |
| `node scripts/test-responsive-reconstruction.mjs` | 103/103 passed across two routes and desktop/tablet/mobile; all 6 recorded page/viewport visual comparisons passed with resolved element identity. |
| `node scripts/test-layout-fidelity-fixes.mjs` | 10/10 passed, including letter-spacing extraction and normal-flow height behavior. |
| `npm run test:visual-fidelity` | 39/39 passed; autonomous repair 30/30 passed. |
| `npm run test:verification-acceptance` | 19/19 passed; incomplete visual coverage continues to fail the acceptance gate. |
| `npm run test:reconstruction` | Reconstruction 12/12, website-understanding 79/79, and workspace reconstruction 82/82 passed. |

Project A remains **not accepted**. The separate SPA fixture had zero valid multi-viewport acceptance comparisons at this checkpoint; the later responsive SPA state-coverage follow-up supersedes that specific status. Reference-site fidelity has not been independently established, a full production Compose rollout and production identity compatibility remain unverified, and the preview can still navigate its own frame to an external host.

### Deployment and dependency verification — 2026-11-27

The deployment check initially exposed two stale test assumptions: its Compose interpolation environment omitted the required credential-encryption key, and its API probe expected the superseded headless contract even though ADR-0004 serves the product UI at `/`. The test now supplies a synthetic key only to Compose validation and verifies that `/` returns the Cloner product HTML, alongside the liveness and readiness endpoints.

| Check | Result |
|---|---|
| `npm run test:deployment` | 25 passed, 0 failed, 0 skipped. |
| Production Compose config | Passed using isolated test-only database variables and a synthetic 32-byte encryption key. |
| Runtime image | Build passed; container runs as the non-root `node` user and Chromium launches successfully. |
| PostgreSQL migration and API integration | A throwaway database applied all 17 migrations, passed an idempotent rerun and live forward-only guard, then verified API startup/shutdown, product UI at `/`, `/healthz`, and `/readyz`. The throwaway database was dropped. |
| Worker integration | Worker reached BullMQ readiness and shut down successfully against a temporary Redis container bound to `127.0.0.1:6379`. |
| `npm audit --omit=dev` and `npm audit` | Both reported zero known vulnerabilities in the current lockfile at scan time. |

The test temporarily started the development PostgreSQL container because it was unavailable before the run and used a throwaway Redis container; both were stopped afterward, and the PostgreSQL volume was retained. These checks establish a local Windows/Node 24.19.0 build and PostgreSQL/Redis integration path, not a deployed production environment, production identity compatibility, or a full production Compose rollout.

The advisory result covers vulnerabilities present in the npm audit database at scan time; it does not establish that dependencies are maintained, correctly licensed, or all necessary. Dependency-usage analysis, license review, maintainer assessment, and a production SBOM remain unverified.

### Responsive SPA state coverage and layout fidelity — 2026-11-27

The state walker previously saved primary-route responsive evidence but omitted it from generated in-URL state pages. The pipeline now captures the configured secondary viewports while each state is active, preserving element measurements and screenshot paths, then restores the original viewport before continuing exploration. The generator and visual-evidence path now use those captures for page-by-viewport acceptance. Additional regressions cover precise DOM geometry, measured flex gaps with auto margins and distributed spacing, table layout properties, active navigation markers, and state navigation without confusing a capture-time trigger marker with replay ownership.

The actual local SPA pipeline run is saved under `artifacts/exp-mwyi6jzebrio`. Its manifest contains three pages (Overview, Positions, History) and three viewports (desktop 1440×900, tablet 768×1024, mobile 390×844). Both generated state pages have tablet/mobile responsive captures with non-empty element evidence and existing screenshots. The saved `_reference/verification.json` records `passed: true`, 9 expected and 9 measured visual comparisons, no comparison failures, no unresolved element identities, no coverage limitations, and 6/6 flow cases. Functional and completeness stages pass; the exhaustive interaction check reports 3/3 safe actionable elements changed state and two intentional skips (already-selected Overview and risk-marked “Flatten book”).

| Check | Result |
|---|---|
| `node scripts/test-spa-depth.mjs` | 52/52 passed, including real exploration, reconstruction, responsive evidence, 9/9 visual comparisons, identity checks, and a negative control that still rejects missing viewport evidence. |
| `node scripts/test-responsive-reconstruction.mjs` | 110/110 passed, including flex-gap inference, auto margins, distributed spacing, and responsive reconstruction regressions. |
| `node scripts/test-layout-fidelity-fixes.mjs` | Passed for precise rect extraction, captured table layout, precise flow width, and generated table CSS. |
| `npm run test:verification-acceptance` | 19/19 passed. |
| `npm run test:exhaustive-interactions` | 12/12 passed, including selected-navigation handling. |
| `npm run test:state-navigation` | 6/6 passed, including replay ownership and active-nav evidence cases. |
| `npm run test:reconstruction` | Reconstruction 13/13, website-understanding 79/79, and workspace reconstruction 82/82 passed. |
| `npm run test:phase0-hardening` | 67/67 passed. PostgreSQL was unavailable at `127.0.0.1:5433`, so this run used the configured memory queue and does not establish database-backed readiness. |

At this earlier checkpoint, before the semantic-table and captured-display corrections below, the primary page reported 16px mean geometry error and 48 unmatched elements in each direction. The later fixture results supersede that geometry measurement. Even with the corrected measurements, this synthetic run does not establish exact DOM equivalence or reference-site fidelity. Preview script navigation still reaches an external host despite the referrer mitigation; database-backed readiness, production identity/key rollout, owner/org-scoped retention, deletion records, pre-existing plaintext cleanup, full production rollout, dependency maintenance/license/SBOM review, Rust migration, reference-site acceptance, and independent review remain open. Project A remains **not met** and production remains **not ready**.

### SPA semantic-table fidelity follow-up — 2026-11-27

The table fixture exposed two independent reconstruction defects after semantic table tags and measured table dimensions were restored. First, `buildComponentCss()` treated a page-scoped `null` layout result as absent and fell through to the legacy index-only map. Since element indices restart on each SPA state page, a colliding index could replace a captured `table-cell` display with another page's `table-row` or `table-row-group`. The CSS builder now respects a page-scoped result, including `null`, and falls back to that element's captured layout. Second, the source chart image was captured as `display:block`, but the generator omitted captured `block` values on the assumption that the browser default matched; the generated inline image added a 4px baseline gap. Captured display values, including `block`, are now emitted.

Earlier reconstruction changes also preserve semantic table sections/cells in generated HTML, table natural-flow dimensions and captured cell boxes, and stable DOM paths shared by primary and responsive captures. The regression suite verifies browser-parsed `thead`/`tbody` nesting, per-page colliding indices, block images, and measured table dimensions. Its new per-page collision test failed before the lookup fix and passed afterward.

| Check | Result |
|---|---|
| `node scripts/test-layout-fidelity-fixes.mjs` | Passed, including the new red/green page-index collision and block-image display regressions. |
| `node scripts/test-spa-depth.mjs` | 52/52 passed. The real exploration/reconstruction path measured all 9 page/viewport comparisons; state navigation and the deliberate risky-control guard also passed. |
| Direct `verifyProjectVisualCoverage()` on `artifacts/exp-mwyka2flwgyw` and its generated project | Intermediate result: 9/9 comparisons passed with zero geometry mismatches among paired elements. The responsive captures were still depth-limited; the follow-up below supersedes its unmatched-element counts. |
| `node scripts/test-responsive-reconstruction.mjs` | 110/110 passed. |
| `node scripts/test-reconstruction.mjs` | 13/13 passed. |

At this intermediate checkpoint, the primary responsive comparison paired only 18 elements at tablet/mobile and reported 46 extra generated elements. The depth follow-up below supersedes those counts.

### Responsive evidence depth and dynamic identity — 2026-11-27

Responsive capture stopped at depth 5 even though generated HTML supports depth 14; a declared `MAX_CAPTURE_DEPTH` was unused while the browser-side callback hard-coded its own limit. Capture now passes the shared element cap (400) and depth (14) into the browser callback. A nested-tree regression failed at depth 8 before the change and passed after it.

The richer evidence then exposed a second identity issue: live clock and quote-cell text changes between sequential viewport captures even when the unique DOM path, tag, class, and ID are unchanged. The responsive mapper now treats the unique path plus those structural attributes as identity and leaves text matching for ambiguous signature fallback. A regression with repeated classless table cells fails before this correction and passes afterward.

| Check | Result |
|---|---|
| `node scripts/test-layout-fidelity-fixes.mjs` | Passed, including the depth-8 capture, dynamic-text identity, cross-page layout-index, block-image, and semantic-table regressions. |
| `node scripts/test-spa-depth.mjs` | 52/52 passed; real exploration and reconstruction measured all 9 page/viewport comparisons. |
| Direct `verifyProjectVisualCoverage()` on `artifacts/exp-mwyl4bven3sc` and its generated project | 9/9 passed, no limitations or ambiguous identities, and zero geometry mismatches among paired elements. Primary page paired 63 elements at desktop/tablet/mobile; state pages paired 41 and 19 respectively. Pixel differences ranged from 0.03% to 3.93%. |
| `node scripts/test-responsive-reconstruction.mjs` | 110/110 passed after the capture-depth and identity changes. |
| `npm run test:verification-acceptance` | 19/19 passed, including fail-closed checks for missing or incomplete visual coverage and measured mismatches. |

The remaining single extra element was an unindexed `<div class="cx-x">` around every page: the reconstruction pipeline wrapped the component builder's already-rooted tree a second time. It now passes the built tree directly to the page generator. An end-to-end regression failed before that change and passes afterward.

The latest real pipeline run, `artifacts/exp-mwylzt3j63ju`, passed all 9/9 viewport comparisons with no coverage limitations, ambiguous identities, missing elements, extra elements, or paired geometry mismatches. The primary page paired all 63 elements at desktop/tablet/mobile; state pages paired 41 and 19. Pixel differences ranged from 0% to 3.91%. `node scripts/test-reconstruction.mjs` passes 14/14 with the wrapper regression; `node scripts/test-spa-depth.mjs` passes 53/53, including a new complete-pairing assertion.

These results establish element parity for the measured local fixture, within its 400-element and depth-14 capture bounds. The SPA harness's separate negative control still rejects a manifest without viewport specifications; its deliberate missing-spec report is distinct from the real pipeline's passing 9/9 coverage. Reference-site fidelity, broader production behavior, and independent review remain open.

### Preview iframe defense in depth — 2026-11-27

The product UI now attaches `sandbox="allow-scripts"` directly to the live preview iframe and sets `referrerpolicy="no-referrer"`. This keeps the browsing-context sandbox in force across frame navigations and suppresses the initial iframe request's referrer before the response policy takes effect. Dashboard and legacy exploration links opened in new tabs now specify `rel="noopener noreferrer"`.

| Check | Result |
|---|---|
| `node scripts/test-platform-ui-pages.mjs` | 30/30 passed, including iframe sandbox tokens and the no-referrer attribute. |
| `node scripts/test-platform-ui-shell.mjs` | Passed; dashboard and legacy exploration preview links both render with `noopener noreferrer`. |
| `npm run test:phase0-hardening` | 67/67 passed. The navigation probe still observes a script-driven request at the external fixture server, with no `Referer`. |

This is defense in depth for the iframe boundary, opener, and referrer. It does not close frame-navigation egress: the tested browser permits the preview to load an external destination inside the sandboxed frame. The passing phase-0 suite includes that known residual as a positive reproduction check, so its pass count must not be interpreted as zero-egress acceptance. Follow-up browser probes below establish that a Playwright-controlled route can stop HTTP navigation while preserving local assets, but CSP and HTTP routing alone do not contain WebRTC traffic.

### Pinned browser request destinations — 2026-11-27

The request guard previously resolved a request hostname, checked the result, then called `route.continue()`. Chromium performed its own later lookup when opening the socket, leaving a DNS-rebinding window between the policy check and the connection. A controlled Chromium probe mapped a hostname that resolved publicly during the guard check to a local fixture at connect time; the fixture received the request.

Remote capture contexts now keep the early route guard and use a per-context loopback HTTP proxy as the final network boundary. For each HTTP request, HTTPS `CONNECT`, or WebSocket destination, the proxy applies the shared hostname/private-address policy and connects to one of the exact IP records returned by that same resolution. It does not resolve the hostname again at socket connect time. Ordinary HTTP and upgrade requests require a random per-context proxy credential. Chromium does not forward the configured credential on its WebSocket `CONNECT` path; that handler is loopback-only and still validates and pins every target. It has no per-context authentication, so a separate local process that can reach the listener may use it while the browser context is alive; the tests do not establish isolation from other local processes.

The authenticated-login flow now uses the shared guarded-context helper and explicitly retains strict TLS certificate verification. Captured-site browser contexts keep the existing certificate behavior. Local fixture opt-in remains supported. Guarded contexts validate the proxy descriptor as an exact `http://127.0.0.1:<port>/` endpoint and fail closed if it is missing or malformed; a lookalike hostname is rejected and its supplied close hook is called.

| Check | Result |
|---|---|
| `npm run test:phase0-hardening` | 95/95 passed. The deterministic public-check/private-connect HTTP and WebSocket cases are blocked before the local fixture receives a request; explicit opt-in reaches the fixture through the proxy. Coverage also checks IPv6 hostname normalization, unavailable/malformed proxy fail-closed behavior, proxy cleanup, and that closing during DNS resolution prevents late HTTP or CONNECT sockets. The test uses the memory queue because PostgreSQL was unavailable at `127.0.0.1:5433`. |
| `npm run test:auth-session` | 15/15 passed, including successful login, MFA pause, and destructive-action guard. |
| `npm run test:browser-pool` | 58/58 passed, including context reuse, recycling, timeout, crash recovery, and leak checks. |
| `npm run test:asset-capture-ssrf` | 17/17 passed; the separate asset transport still connects only to validator-pinned addresses. |
| `npm run test:exploration` | Pipeline smoke 16/16 and four fixture sites 76/76 passed. Two widget click attempts timed out, but the dropdown and modal states had DOM and screenshot evidence. |

These are local synthetic fixtures; they establish the tested resolver-split and proxy lifecycle behavior, not production proxy compatibility or behavior against every public site. Chromium does not forward the configured proxy credential on WebSocket `CONNECT`; that listener binds to loopback and validates/pins each destination, but it has no per-context authentication. A separate local process able to reach the listener may use it while the browser context is alive; the tests do not establish isolation from other local processes. The independent preview iframe in the user's viewing browser remains outside the server-controlled capture proxy: script-driven frame navigation still reaches an external host. Preview zero-egress acceptance is still unmet.

### Preview browser boundary probes — 2026-11-27

The live preview is served as HTML to the user's browser. That browser is outside the capture proxy. A local probe using the actual sandbox/CSP policy confirmed that a script can navigate its frame to an external host. Adding CSP `navigate-to 'self'` did not help in the installed Chromium; Chromium logged that the directive was unrecognized and sent the request.

`npm run test:preview-egress` passes 8/8 observations. A Playwright-managed context with an explicit same-origin `/preview/job/` route allowlist blocks and locally fulfills the external navigation while loading the captured stylesheet and image. A separate sandboxed preview probe sent STUN UDP packets and opened a TCP TURN connection to loopback fixtures despite `connect-src 'none'`; this demonstrates that CSP and HTTP routing alone do not establish zero network egress. In a direct flag probe, `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` stopped the UDP STUN packets but still opened a TCP TURN connection; `--disable-webrtc` did not stop the UDP probe.

The tests send no probe traffic to the public Internet. They show that browser-managed HTTP routing is a useful layer, but the script-enabled interactive preview needs an operating-system or container network boundary that denies egress. That boundary was not present in the direct iframe design. A later follow-up moved the product preview to a server-managed renderer with screenshot/input relay and a networkless production container; the direct sandboxed iframe remains only as a negative-control fixture because it still demonstrates the browser boundary failure.

### Workspace CSS scope after root-wrapper removal — 2026-11-27

The SPA reconstruction removed an unindexed `.cx-x` wrapper around the generated page. A separate end-to-end workspace run then exposed three failures: generated workspace CSS still targeted `.cx-x .cx-N`, so active tab changes could not reveal the newly selected panel. The builder now scopes docking, active-tab, and collapsed-pane rules beneath the emitted `body[data-page]` root. The workspace regression also asserts that generated CSS contains the correct root scope and no `.cx-x` selector.

`node scripts/test-workspace-reconstruction.mjs` passed 83/83 after the selector repair; the same suite had 79 passes and three failures before it. The latest `npm run test:reconstruction` aggregate passed reconstruction 14/14, website-understanding 79/79, and workspace reconstruction 83/83. This closes the observed wrapper-removal regression for the synthetic workspace fixture; reference-site fidelity and independent review remain open.

### Isolated preview renderer and legacy viewer recovery — 2026-11-27

The prior iframe preview allowed script-initiated navigation to reach an external host. The fix removes clone HTML execution from both user-facing browser paths. Platform `/preview/:id/*` responses now return 410 after the existing task authorization check; the stable `/preview/:id` link redirects to the final-project page. The CLI dashboard's `/preview/:run` link returns to its own viewer, while deeper raw paths return a non-executable refusal document.

The renderer is a separate Chromium process controlled over a private Unix socket (Windows named-pipe support is exercised by its local harness). The API copies bounded project files into a UUID-scoped preview directory and excludes symlinks, auth/private paths, `.env*`, and credential-shaped filenames. The renderer serves a loopback-only origin, allows only that session's captured files, blocks other browser requests and navigation, disables WebSockets and service workers, and returns JPEG screenshots. Browser input is relayed through size-limited, rate-limited API requests. Element picking returns only a generated selector and bounded tag/class/text metadata. The API retains the existing task-owner check, caps active previews at four per process, reserves those slots before copying files or starting Chromium, expires idle previews after fifteen minutes, limits input JSON to 8 KiB, and rate-limits interaction events.

Production Compose now runs the renderer with `network_mode: none`, `read_only: true`, read-only preview content, a private IPC volume, dropped capabilities, and `no-new-privileges`. A first actual container launch failed because Chromium Crashpad attempted to use the default home path on the read-only root filesystem. Setting `HOME=/tmp` and providing a bounded writable tmpfs fixed startup. The rebuilt image launched the renderer with no non-loopback network interface; a direct `fetch("http://1.1.1.1/")` failed. A separate API-like container then used a read-only mount of the actual Docker IPC volume to pass health, session creation, JPEG frame, click input, and deletion through the Unix socket. This is runtime evidence for the Docker network and IPC boundaries, combined with browser fixtures that verify local assets, interactions, frame-navigation replacement, and no request reaching the external local fixture.

A deterministic burst test found that four simultaneous renderer session creates all returned 201 when `maxSessions` was two and one session was already active. The renderer now reserves capacity before its first asynchronous browser operation; the API reserves its own slot before copying project files. With four concurrent requests, the renderer now admits only the one available slot and returns 429 for the other three. The API-level burst check also admits only the three remaining slots when one of four is occupied.

A second renderer probe found that frame requests could overlap Chromium screenshots, repeated requests could drive screenshots faster than the UI polling cadence, and page interactions accumulated in an unbounded per-session promise chain. Screenshots, input, and element picks now share a serialized per-session operation queue capped at eight pending operations; successful frame captures have a 250 ms minimum interval (four per second per session) and are single-flight. Both viewers poll every 400 ms. Excess work is rejected as HTTP 429 and preserved through both the platform and legacy CLI APIs. Delayed-browser regressions demonstrate sequential throttling, one admitted screenshot and three 429 responses from a four-frame burst, eight admitted mouse moves and four 429 responses from a twelve-input burst, and backpressure through both public APIs.

Reviewing both APIs also found that the older CLI dashboard checked its four-session cap before an asynchronous renderer launch but did not reserve capacity before copying project files. It now reserves and releases slots around the copy and renderer call, matching the platform API. A six-request regression with one existing session admits only three and returns 429 for the other three.

The preview-copy walk previously called `readdirSync`, which materialized every directory listing before checking the file cap; directory count and nesting depth were not bounded. It now reads directory handles incrementally and rejects projects above 20,000 total entries or 64 nested directories, while retaining the existing 10,000-file, 64 MiB per-file, and 512 MiB aggregate byte limits. Tests confirm ordinary nested assets still copy, sensitive files stay excluded, and entry/depth rejection removes the partially copied session directory.

The renderer's private session-info response also returned document-controlled title and URL strings without a length cap. It now returns at most 240 title characters and 2,048 URL characters; a browser fixture sets a 20,000-character title and URL and verifies both responses remain bounded.

The first exact-Compose asset probe then found that the opaque preview origin could load local images and stylesheets but Chromium rejected captured fonts. The local font request failed because the preview's sandboxed document has an opaque `null` origin and the asset response did not include CORS permission. The renderer now adds `Access-Control-Allow-Origin: null` only to `.woff`, `.woff2`, `.ttf`, and `.otf` responses; it does not grant wildcard CORS. Browser fixtures verify the header and successfully load a captured font.

The production Compose integration probe now exercises the running API and networkless renderer with a captured image, stylesheet, and font; a blocked external image; a click that changes the screenshot; script-driven, clicked-link, and meta-refresh navigation to an external host; then session cleanup. It also inspects the live renderer container's network interfaces and attempts direct egress to `1.1.1.1`. The asset and interaction path passed, each tested external navigation became the local “Navigation blocked” page, the renderer had no non-loopback interface and no direct egress, and only the uniquely named test project's containers, volumes, and generated files were removed.

An authenticated route trace found that preview-session and legacy viewer handlers used the loopback/authentication guard but omitted the platform's soft tenant-scope resolver. Requests naming an organization could therefore have that selected scope silently ignored. All preview creation, frame, input, element-pick, delete, and legacy viewer routes now resolve an explicitly requested organization; authorization also requires the selected organization to match the job's owning organization. A mismatch returns the same 404 as a missing resource. The production Compose probe creates a temporary database-backed user and organization, confirms that the authenticated owner can preview a personal task without an org selector, then confirms selecting that organization cannot create or operate a preview for the personal task. The session remains usable by its owner after denied frame/input/pick/delete requests, and the legacy viewer also denies the mismatched scope. User, organization, session, and task fixtures are cleaned up by the test.

| Check | Result |
|---|---|
| `npm run test:isolated-preview` | Preview-copy limits 6/6, renderer 24/24, and API 28/28 passed, including bounded directory enumeration/depth, opaque-origin font CORS and actual font loading, document metadata caps, explicit tenant-scope matching, concurrent session-creation limits, sequential frame throttling, single-flight frame capture, bounded input queues, API backpressure status, org-scoped artifact resolution, and ownership denial. |
| `npm run test:phase0-hardening` | 88/88 passed, including platform raw-preview refusal, legacy session-cap reservation, sequential/concurrent frame throttling, and the legacy dashboard screenshot, picker, input, and navigation path. PostgreSQL was unavailable; the suite used its configured memory queue. |
| `npm run test:security-hardening` | 73/73 passed, including path containment and credential filtering during export. |
| `node scripts/test-platform-ui-pages.mjs` | 30/30 passed, including the final-page canvas and input relay. |
| `docker compose -f docker-compose.prod.yml config -q` | Passed with test-only environment values; parsed topology confirmed the networkless renderer and the content/IPC mount modes. |
| `node scripts/test-deployment.mjs --docker-only` | 19 passed, 0 failed, 1 skipped by request. It checks the parsed Compose boundary, rebuilds and launches the runtime image, confirms Chromium starts with no network interfaces beyond loopback and no direct egress, and verifies cross-container IPC over a read-only API mount. The PostgreSQL/Redis section was intentionally not run. |
| `npm run test:reconstruction` | Passed during this revalidation: reconstruction 14/14, website understanding 79/79, and workspace reconstruction 83/83. |
| `node scripts/test-responsive-reconstruction.mjs` | 110/110 passed, including the multi-route, multi-viewport behavior and geometry checks. |
| `npm run test:verification-acceptance` | 19/19 passed; incomplete flows, visual coverage, and failed evidence remain acceptance blockers. |
| `npm run test:tenant-isolation` | 57/57 passed against a fresh PostgreSQL container with a tmpfs data directory; repository and HTTP middleware checks include cross-org and personal-scope reads/writes/deletes, forged tenant contexts, role checks, denial auditing, and 16 concurrent groups combining org-scoped lists with cross-org reads/cancels. The container was stopped and auto-removed afterward. |
| `npm run test:auth-db-sessions` | 6/6 passed against a separate tmpfs-backed `cloner_test_*` database after all 17 migrations: active-session lookup, single-session revocation, revoke-all, disabled-account rejection, and test-user/session cleanup. The test requires an explicit test-database flag. |
| `npm run test:production-compose` | Passed in a fresh, uniquely named Compose project with generated test settings: PostgreSQL, Redis, migrator, API, isolated renderer, and worker all reached their expected states; all 17 migration records were present; the live renderer had no non-loopback interface or direct egress and reported cgroup limits of 2 CPUs, 3 GiB, and 512 PIDs; local image/CSS/font assets loaded; the API relayed JPEG frames and click input; script-, link-, and meta-refresh navigation was blocked; and the preview was deleted over the production read-only IPC mount. A database-backed authenticated test user/org verified that explicit tenant scope blocks preview creation and frame/input/pick/delete/viewer access to that user's personal task while leaving unscoped owner access intact. A follow-up production Compose probe used two authenticated owners, distinct organizations, personal tasks, and preview sessions: the real Compose API denied cross-owner frame/input/pick/delete calls with 404; selecting an owner’s own org for a personal task returned 404, and a non-member org selector returned 403. A companion harness ran the production `startPlatform` API code against the same migrated PostgreSQL and renderer volume with synthetic completed org-owned jobs registered through its memory queue; rightful members could create, render, pick, interact with, and delete their previews, while a multi-org member selecting the wrong org and cross-owner org-session operations received 404. Simultaneous five-frame bursts per org session produced distinct valid JPEGs with excess requests rate-limited, and concurrent authorized clicks preserved separate owner frames. A bounded 2.5-second JavaScript spin plus a 128 MiB allocation completed, and a second preview rendered afterward. Test-owned containers, volumes, and temporary files were removed. |

Remaining verification includes production rollout with operator credentials, larger-scale concurrent authenticated preview traffic across tenants and broader concurrency across production clone/artifact routes, sustained or aggregate CPU/memory/PID exhaustion under hostile pages, other browser egress channels and hostile asset combinations beyond the exact Compose fixtures, and independent security review. The bounded hostile-page test verifies recovery from a finite CPU spin and memory allocation; it does not prove resistance to resource-limit exhaustion. The preview isolation fix closes the observed direct browser navigation path only when the configured renderer runs with its OS/container network boundary. Directly starting the renderer on a normal host network does not provide the same zero-egress guarantee. Database readiness in the isolated production Compose test passed; reference-site fidelity, production workload capacity, Rust migration, and Project A acceptance remain open.

### Production Redis worker reconstruction acceptance — 2026-11-27

The first live worker acceptance run exposed two concrete integration defects. The v2 exploration finalizer rewrote `exploration.json` with `behaviors: []` after the interaction recorder had captured overlays, so reconstruction derived no replay records and the strict functional/completeness gates correctly failed. The finalizer now carries forward the recorder's behavior array, using an empty array only when no behaviors were captured. The four-site exploration fixture suite now checks that the widgets fixture's captured behaviors survive finalization and resolve into replay records; `node scripts/test-exploration-fixtures.mjs` passed 78/78, with 4 behaviors and 4 derived records on that fixture.

The production image also omitted `scripts/compare-clone.mjs`, although the verifier invokes it for stage-three visual comparison. That produced “compare failed — no parseable report” and no comparison artifact; it was an execution/package failure, not evidence of measured pixel or token drift. The runtime image now includes that comparator, and the production Compose worker probe asserts the required entry point exists. The synthetic worker page opens an accessible dialog so the interaction recorder's documented overlay path captures a real behavior that can be reconstructed and replayed.

| Check | Result |
|---|---|
| `npm run test:production-compose` | Passed in a fresh isolated production Compose project. PostgreSQL, Redis/BullMQ, API, renderer, and worker started; all 17 migrations were present; the actual API submission completed a v2 worker job and produced a non-empty export. The production API rejected the private fixture target. The worker's strict functional, optimization/completeness, and visual stages all passed; its flow matrix passed 4/4 cases with no bugs or execution error; and multi-viewport visual coverage passed 3/3 (desktop, tablet, mobile) with no limitations or failures. The stage-three comparison report was written. Renderer isolation, local image/CSS/font loading, click interaction, blocked external navigation, API readiness, and test-owned Compose cleanup also passed. |
| `node scripts/test-exploration-fixtures.mjs` | 78/78 passed across multi-route, SPA, widgets, and lazy-scroll fixtures; widgets behavior preservation and replay derivation are covered. |
| `npm run test:flow-matrix` | 19/19 passed, including real failing-case gating and persisted empty-matrix limitation without a runtime error. |
| `npm run test:verification-acceptance` | 20/20 passed, including fail-closed flow, behavior, and visual evidence. |
| Syntax and whitespace checks | `node --check` passed for the touched JavaScript; `git diff --check` passed (Git reported existing LF/CRLF normalization warnings). |

This closes the verified single-page synthetic production-worker acceptance slice and fixes the missing visual-verifier runtime dependency. It does not establish fidelity on an authorized real reference site, broader multi-route production acceptance, operator-configured rollout, sustained hostile-workload limits, Rust migration, or independent review. Phase 0 and Project A remain **in progress**; the overall production verdict remains **not ready**.

### Follow-up revalidation — 2026-11-28

The multi-route responsive reconstruction suite was rerun after the production-worker fixes: `node scripts/test-responsive-reconstruction.mjs` passed 117/117, including browser comparison of the original and generated clone at desktop, tablet, and mobile widths across two routes. The live production Compose worker acceptance recorded above was run on 2026-11-27; the only changes after that run were this documentation update.

Fresh `npm audit --omit=dev --json` and `npm audit --json` runs on 2026-11-28 both exited 0 and reported zero known advisories; npm reported 192 installed dependency entries, including 183 production and 10 optional entries. This is an advisory snapshot only. License compatibility, maintenance health, unused direct dependencies, and a production SBOM remain unreviewed.

### Route-scoped replay and strict worker acceptance — 2026-11-28

An independent read-only review of the current implementation identified three acceptance risks: interaction captures were not scoped to the route where they were observed, the production Compose harness could print success without requiring every verifier stage and evidence set to pass, and the worker fixture enabled the broad private-target bypass on a shared service network. The review did not change repository files.

Interaction captures now carry their source `pageId`; route-specific screenshots no longer overwrite one another when routes reuse a trigger ID. Reconstruction derives and replays only records belonging to the current page. The flow verifier resolves behavior and runtime evidence per generated page, and legacy captures without page identity are accepted only when the trigger is unambiguous across captured routes. A three-route browser regression uses the same control ID and label on every route: the first two open different dialogs, and the third is inert. It verifies the two distinct captures and replays, route-local flow results, and rejection of ambiguous legacy evidence. This run also exposed and fixed a structural-path mismatch: the emitted page has no extra `.cx-x` wrapper, so the matcher now starts at the actual generated root.

The production worker fixture now uses an exact URL exception for its synthetic private API target. A sibling path stays denied, and a path-scoped exception cannot authorize a proxy `CONNECT` tunnel. The Compose harness reports success only after the task's verification result, all three stages, flow cases, required viewport comparisons, and a nonempty visual comparison report pass.

| Check | Result |
|---|---|
| `node scripts/test-multi-route-replay.mjs` | Passed: three routes with a repeated control ID/label produced two distinct captured dialogs and two passing route-local replays; the inert route and ambiguous legacy capture remained unassigned. |
| `npm run test:reconstruction` | Passed: reconstruction 14/14, website understanding 79/79, and workspace reconstruction 83/83. |
| `npm run test:flow-matrix` | 19 checks passed, including failed-case gating and persisted empty-matrix limitations. |
| `npm run test:verification-acceptance` | 20 checks passed, including fail-closed behavior and flow evidence. |
| `node scripts/test-responsive-reconstruction.mjs` | 117 checks passed across the local multi-route, multi-viewport fixture. |
| `node scripts/test-exploration-fixtures.mjs` | 78 checks passed across four local fixtures; two widget click attempts timed out, while the required DOM and screenshot evidence remained present. |
| `npm run test:phase0-hardening` | 96/96 passed, including exact private-URL allowlisting and sibling-path rejection. |
| `npm run test:security-hardening` | 73/73 passed. |

| `npm run test:asset-capture-ssrf` | 17 checks passed. |
| `npm run test:production-compose` | Passed in a fresh isolated Compose project: all 17 migrations, API/Redis/BullMQ worker, strict three-stage verification, complete flow and viewport evidence, export, renderer isolation, and private-target rejection passed. The harness cleaned up its own containers, volumes, and temporary files. |

These results harden route identity and prevent the local production harness from reporting false acceptance. They use synthetic local fixtures and do not establish fidelity on an authorized external reference site, broad production workload capacity, operator-configured rollout, or Rust migration. The review findings have been addressed in this working tree, but a post-fix independent review and the directive's three independent verification passes remain outstanding. Project A remains **not accepted** and the production verdict remains **not ready**.

### Durable task-deletion records — 2026-11-28

The database task repository previously deleted tasks directly. The `artifacts` and `task_events` rows then disappeared through foreign-key cascades, leaving no durable database record of which task was deleted. The platform DELETE route also ignored database-delete failures and removed the local task directory anyway.

Migration `051-task-deletion-ledger.sql` adds a minimal append-only ledger without foreign keys to task, user, or organization rows, so the deletion record survives their cascades. It stores only task/owner/org/actor UUIDs, a constrained reason, artifact count, and deletion timestamp; it does not store URL, task options, cookies, session state, paths, or artifact payloads. `task-repository.deleteTask()` now locks the matching owner row, counts artifacts, deletes the task, and inserts the ledger record in one transaction. A same-owner retry can read the prior receipt without creating a duplicate. The platform DELETE route now commits this transaction immediately after authorization, before releasing the browser session, preview, quota, queued work, or local directory. It returns a generic 503 on failure and leaves those runtime resources intact for retry.

The regression was first run before the migration existed and failed at the expected missing-ledger check. A focused read-only review then found that other runtime teardown still preceded the database transaction and that static test-trigger names could collide across parallel runs. The route now commits first, the failure test confirms the active browser session remains available, and each run uses unique trigger/function names. After these corrections, `npm run test:task-deletion-ledger` passed 11/11 checks against a disposable tmpfs-backed PostgreSQL 16 database. It verified all 18 forward-only migrations, refusal of an unexpected database name, foreign-owner 404 with no side effects, rollback of task/artifact cascades when a database trigger rejects the ledger insert, 503 with both task directory and browser session preserved, successful owner retry with a durable record, concurrent idempotent deletion, missing-task denial, and the ledger's privacy-minimal schema.

`npm run test:phase0-hardening` passed 96/96 after the workspace-configured platform startup applied the additive migration. `npm run test:production-compose` passed in a fresh isolated Compose project with all 18 migrations, the live Redis/BullMQ worker, all three strict verification stages, 4/4 flow cases, 3/3 viewport comparisons, export, renderer boundaries, and test-owned cleanup. The focused deletion-ledger test is the evidence for the new DELETE transaction; the production Compose clone job is separate coverage.

This covers the legacy API path where a local task is explicitly mapped to a PostgreSQL task row. It does not yet connect v2 job deletion or the scheduled filesystem retention sweep to the database ledger/artifact rows. Owner/org-scoped retention, cleanup of pre-existing plaintext artifacts, production key rollout, reference-site fidelity, and independent post-fix review remain open. Project A remains **not accepted** and production remains **not ready**.

### Marker-gated artifact retention — 2026-11-28

The sweep previously treated every child directory of `artifacts/.lifecycle-staging` as an authorized interrupted deletion. That meant a markerless or unrelated evidence directory placed there could be removed by the next sweep. The sweep now quarantines entries without a matching lifecycle marker and preserves them. Finalization checks that the staging root and staged entry are real directories rather than symlinks; the manifest must contain `lifecycleState: "staged-delete"`, a safe `jobId` matching the staging name and sweep suffix, a valid non-future staging time, a non-pinned state, and consistent scope/expiry metadata. Freshly staged jobs record their scope. For compatibility, older markers infer scope only from existing `orgId` or `managedLegacy` fields. The marker is revalidated immediately before both interrupted and newly staged data is removed.

| Check | Result |
|---|---|
| `npm run test:artifact-lifecycle` | 66/66 passed against a temporary artifact base, including valid interrupted deletion, old-marker scope inference, markerless and mismatched-ID preservation, staging-root junction rejection, and PostgreSQL retention bookkeeping. |
| `node scripts/test-data-integrity-hunt.mjs --only-h5a` | 11/11 filesystem retention checks passed, including preservation of unknown staged evidence. |
| `npm run test:worker-infra` | Memory and mock BullMQ paths passed, including managed retention and partial-failure reporting. All eight live-Redis checks skipped because Redis was unreachable. |
| Syntax and targeted `git diff --check` | Passed. Git printed only its line-ending normalization warnings for modified files. |

The full `node scripts/test-data-integrity-hunt.mjs` run stopped before H5a: its Windows `tar` artifact-backup step failed to visit a fixture directory, and the harness then crashed while reading the sidecar that the failed backup had not produced. The focused H5a run isolates and verifies the retention changes, but the backup portability and full-hunt crash remain open.

This fixes finalization of staged evidence directories under `artifacts/`. Generated v2 project output lives in a sibling `<jobId>-project` directory and is outside this sweep; no cleanup was added for those existing outputs. Safe retention for that directory, synchronization of scheduled filesystem cleanup with database artifact rows, and v2 deletion-ledger coverage remain open. Overall Phase 0 and Project A acceptance are still in progress.

### V2 task deletion ledger — 2026-11-28

The earlier deletion-ledger fix covered legacy tasks whose filesystem metadata already carried a PostgreSQL row ID. The authenticated v2 POST route created a database mirror asynchronously but retained its row ID only inside that request handler. A later DELETE could cancel the in-memory queue entry without finding the mirror or creating a durable deletion receipt. The internal v2 queue entry now carries the mirror promise, row ID, and creator identity; v2 rows also persist the selected organization. DELETE waits for a pending mirror and commits the existing owner-filtered deletion transaction before releasing sessions, previews, quota, or queued work. For an organization job, an authorized member can act on the creator-owned task; the ledger keeps the creator as owner and records the member as actor.

The focused regression holds a browser-free v2 queue job, delays its PostgreSQL mirror insert, and immediately issues DELETE. It checks that the pending insert cannot escape without a receipt, that the organization and separate actor are recorded, and that a forced ledger-write failure returns 503 while preserving the task row and queued work for retry. An additional red/green case forces the initial v2 mirror insert to fail: DELETE now retries mirror creation once, returns 503 without cancelling the job if both attempts fail, then succeeds with a durable receipt when the database recovers. `node scripts/test-task-deletion-ledger.mjs` passed 16/16 against a disposable PostgreSQL 16 container backed by tmpfs after all 18 migrations were applied. The database name was test-specific; no workspace or production database was used.

For authenticated v2 jobs, DELETE now fails closed after two unsuccessful mirror-creation attempts, leaving the queue job available for a later retry. Mirror creation remains best effort at submission time, and deletion tracking depends on the live in-memory queue entry; recovery after process or registry loss is not established. No generated project or artifact files are deleted by this change. Safe retention for sibling `<jobId>-project` outputs and synchronization of scheduled filesystem retention with database artifact rows remain open. Project A acceptance remains unmet and the production verdict remains **not ready**.

### Artifact database inventory and retention trace — 2026-11-28

A source search of the runtime found `taskRepo.addArtifact()` only at its definition in `src/database/task-repository.js`; no runtime call site or other `INSERT INTO artifacts` writer exists under `src/`. The v2 worker writes exploration evidence to the filesystem and reconstructs the site into a sibling `<artifactsDir>-project` directory (`src/queues/pipeline-job.js:83-100, 156-162`). PostgreSQL task mirrors therefore do not currently establish a complete inventory of those generated files.

The database retention functions `dbMarkExpired()` and `dbPurgeExpired()` only transition rows in `artifacts`; they do not remove corresponding files. The filesystem `sweep()` independently selects directories from lifecycle manifests and does not consult or update artifact rows. As a result, scheduled cleanup is not synchronized across the two stores, and the deletion ledger's `artifact_count` is a count of database artifact rows rather than a verified count of files on disk; it may be zero for a task that has generated filesystem outputs.

No backfill or deletion was performed. The next lifecycle design must decide which generated files receive database records, define stable relative paths for both the evidence tree and sibling project tree, and make row-state transitions recover safely with filesystem staging. Safe retention and ownership rules for existing `<jobId>-project` directories remain unresolved; existing outputs must be inventoried and preserved during that work.

### Memory queue and failover execution integrity — 2026-11-28

The memory queue previously completed a queued item when it had no in-process `run` function. That made a no-op look successful. During failover, the dispatcher could hand off such an item and the controller could move the job assignment to another region even though no executor ran. The queue now marks missing-executor jobs as errors and records them in dead-letter history. The memory failover dispatcher checks for an executable closure before enqueueing; a rejected handoff leaves the assignment on its original region with `pendingReroute` set for a later retry.

| Check | Result |
|---|---|
| `node scripts/test-worker-queue.mjs` | Memory backend checks passed, including error status and dead-letter retention for a missing executor. BullMQ checks skipped because Redis is not configured. |
| `node scripts/test-failover.mjs` | 78/78 passed; the new regression confirms rejected dispatch creates no queue entry. Real Redis checks skipped because Redis is unreachable. |
| `node scripts/test-endpoints.mjs` | 22/22 passed, including rejection of the legacy resolver-object shape instead of no-op completion. |
| `node scripts/test-distributed-plane.mjs` | 39/39 passed; failover preserves the old region and pending retry state when no executor is available. Redis contract probe skipped because local Redis is unavailable. |
| `npm run test:phase0-hardening` | 96/96 passed. |
| JavaScript syntax and `git diff --check` | Passed; Git emitted only line-ending normalization warnings. |

This closes the observed in-process false-success path. Live BullMQ execution and cross-process failover were not exercised in this environment because Redis is unavailable; the memory-mode checks do not establish those deployment paths.

### Visual viewport acceptance validation — 2026-11-28

The visual acceptance gate filtered malformed viewport records out of `configuration.viewportSpecs` and then computed its expected comparison count from only the surviving entries. A two-route red regression supplied one valid desktop record and invalid tablet/mobile records; the verifier silently reduced the expected matrix from six comparisons to two and returned `passed: true`. The exploration policy writes its selected viewport records directly to the manifest, so silently dropping an invalid configured viewport could make a partial result look complete.

The gate now rejects the viewport set if any record is malformed, viewport names or dimensions are duplicated, or multiple records claim to be primary. Invalid sets produce an explicit “viewport specifications are missing or invalid” limitation with zero measured comparisons. The responsive reconstruction regression failed before this change with 117 passes and the expected false-acceptance failure; after the change, `node scripts/test-responsive-reconstruction.mjs` passed 118/118. `npm run test:verification-acceptance` passed 20/20, and `npm run test:reconstruction` passed reconstruction 14/14, website understanding 79/79, and workspace reconstruction 83/83.

`npm run test:production-compose` also passed against a fresh isolated Compose project after all 18 migrations. The live Redis/BullMQ worker completed a v2 reconstruction and export; all three verification stages passed, all 4 flow cases passed, and the production report measured all 3 configured viewports with no visual failures. The test removed only its own containers, volumes, and temporary files.

This closes the malformed-viewport false-acceptance path and confirms the default production viewport contract still passes. It does not establish fidelity on an authorized external reference site, broader production workload capacity, or Project A acceptance; those gates remain open.

### Required verification-stage presence — 2026-11-28

The shared acceptance helper previously treated `stages: []` as “no failed stages.” With a passing flow matrix, that incomplete input returned acceptance. A regression also confirmed that omitting `optimization-completeness` was not detected. The production verifier always runs three named stages: `functional`, `optimization-completeness`, and `visual`.

The helper now blocks acceptance if any required stage is missing or appears more than once, and reports the stage issue in `failedStages`. Its fixtures use the production stage names, including the flow-matrix integration test. The regression failed before the fix with two false-acceptance failures; afterward `npm run test:verification-acceptance` passed 22/22 and `npm run test:flow-matrix` passed 19/19.

After this change, `npm run test:production-compose` passed again in a fresh isolated project: all 18 migrations applied; the live Redis/BullMQ worker completed reconstruction and export; all three named stages passed; all 4 flow cases and all 3 visual viewports passed; and only test-owned containers, volumes, and temporary files were removed. Missing operator-configured rollout, authorized reference-site fidelity, and Project A's broader production acceptance remain outstanding.

### Behavior-check status validation — 2026-11-28

The behavior portion of the same acceptance helper trusted `behaviorReport.ok === true` without rejecting a check whose result was outside the supported `pass`/`fail`/`skip` vocabulary. A red regression supplied an unknown result and was incorrectly accepted. Behavior reports now add a limitation when a check has no nonempty ID or has an unknown result; existing failure and explicitly allowed skip handling remains in force.

`npm run test:verification-acceptance` passed 23/23 after the change. `npm run test:behavior` passed 20/20 behavior-model checks and 16/16 store/verifier checks. A fresh `npm run test:production-compose` then passed with all three stages, 4/4 flows, and 3/3 visual viewports; the test cleaned up only its own containers, volumes, and temporary files.

### V2 bundle inventory and paired retention — 2026-11-28

The earlier lifecycle trace found no runtime writer for PostgreSQL `artifacts`, and the filesystem sweep removed the evidence directory while leaving the sibling `<jobId>-project` tree. New authenticated v2 jobs now register two logical bundle rows when their task reaches a terminal state: one for the evidence directory and one for the generated project. The inventory uses canonical relative paths, regular-file byte totals, no symlink following, bounded file/byte counts, and a partial unique index from migration `052-v2-artifact-bundles.sql` for idempotent synchronization. Ownership and `org_id` come from the existing task row. Bundle counts describe two logical deliverables, not individual files.

Filesystem expiry stages the project directory inside the evidence directory after checking both are real directories under the artifact root; a later sweep can recover a staged evidence tree and its still-sibling project after interruption. PostgreSQL marks only bundle rows expired, then tombstones them only after the filesystem sweep confirms the matching job was deleted or both expected paths are absent. The database integration verifies two rows move from active through expired to purged alongside both directory removals. Completed v2 DELETE commits the existing owner/actor deletion receipt first, then sets immediate expiry and removes the paired output; `artifact_count` is now two for a fully inventoried v2 task.

| Check | Result |
|---|---|
| `node scripts/test-artifact-lifecycle.mjs` | 74/74 passed, including real PostgreSQL upsert/idempotency, paired sweep, and database tombstones. |
| `node scripts/test-managed-artifact-lifecycle.mjs` | 4/4 passed against a real synthetic exploration output plus its project sibling. |
| `node scripts/test-task-deletion-ledger.mjs` | 18/18 passed against a disposable PostgreSQL database with all 19 migrations, including HTTP completion inventory and completed-task paired deletion. |
| `node scripts/test-endpoints.mjs` | 22/22 passed against a separate disposable database. |
| `npm run test:phase0-hardening` | 96/96 passed. |
| `npm run test:security-hardening` | 73/73 passed. |
| JavaScript syntax checks | Passed for all modified runtime and test files. |

Both disposable test databases were removed after their suites. Existing historical outputs were not backfilled or deleted by this change. At this checkpoint, new jobs still used `artifacts/<jobId>` even when their database rows carried an organization; the organization-scoped storage follow-up below closes that gap for new org-owned v2 jobs. Missing/best-effort task mirrors can still leave outputs unregistered; mirror registration failures surface as `inventory_error`. Older artifacts/per-file rows are not backfilled, and focused tests do not establish live Redis-backed execution. Active-run deletion behavior is covered in the follow-up below. Phase 0 and Project A remain incomplete.

### Active v2 deletion cleanup — 2026-11-28

DELETE now inventories an active v2 job's existing evidence and project output before its database task is removed, so the durable receipt counts the logical bundles already present at deletion time. It then marks the queue entry cancelled and registers paired filesystem cleanup with the queue. While the writer is still running, the API returns `cleanupPending: true` and leaves the output intact. The actual artifact path is published as soon as the store is created: memory mode stores it on the queue entry, and BullMQ sends it in an early progress event. The queue runs cleanup once the writer exits; its callback marks the lifecycle as deleted and uses the paired staged sweep. A retry can rerun a failed deferred cleanup while the queue entry remains available.

The HTTP integration test exercised that sequence against an isolated PostgreSQL database with all 19 migrations: DELETE returned success with cleanup pending, recorded `artifact_count = 2`, preserved both directories while the synthetic writer was held, and removed both after release. `node scripts/test-task-deletion-ledger.mjs` passed 20/20 at that checkpoint. `node scripts/test-worker-queue.mjs` passed the memory and mocked BullMQ QueueEvents cleanup-once regressions; live Redis/BullMQ smoke checks skipped because Redis was not configured.

The production Compose probe verifies the live Redis/BullMQ deferred-delete path: it deleted an org-owned task while the worker still reported `exploring`, observed `cleanupPending: true`, then confirmed QueueEvents completion removed both evidence and project directories. `scripts/test-production-compose.mjs` asserts and prints this evidence. The focused queue smoke skips live Redis when Redis is not configured. At this checkpoint, durable restart recovery had only database-backed runner coverage; the later API crash/restart acceptance below supersedes that limitation. Cleanup of outputs that lack a valid lifecycle manifest fails closed. Organization-owned v2 jobs now use an org-scoped filesystem path; personal jobs retain the legacy layout, per-user path isolation is open, existing outputs are not backfilled, and Phase 0 and Project A acceptance remain incomplete.

### Durable deferred-delete recovery — 2026-11-28

An active-delete callback previously existed only in the API's in-memory queue registry. If that API process exited before the worker's terminal QueueEvents notification, the task and artifact rows had already been deleted and no durable record identified what output to clean. Migration `053-v2-artifact-cleanup-outbox.sql` adds a minimal cleanup outbox row in the same transaction as the deletion receipt. It stores the deleted task ID, generated job ID, and database-owned organization ID; it stores no URL, task content, credentials, or filesystem path.

The API claims cleanup rows with short leases and opaque lease tokens, checks BullMQ execution state, removes work that is still waiting, and leaves active or unknown jobs pending. Once execution is terminal, it derives the supported legacy or organization path, requires the matching job and scope in the lifecycle marker, and removes the evidence/project pair through the existing staged sweep. A startup run, 15-second retry loop, and the immediate queue completion callback share this recovery service. Errors are retried with bounded backoff; an unknown state or invalid marker never authorizes deletion.

| Check | Result |
|---|---|
| `node scripts/test-task-deletion-ledger.mjs` | 28/28 passed against a fresh disposable PostgreSQL database with all 20 migrations. It verifies transactional outbox creation, exclusive lease claims and renewal, stale-token rejection, active/unknown-state preservation, organization-marker mismatch preservation, simulated loss of the queue-local cleanup callback, and successful fresh-runner batch recovery. The disposable database container was removed. |
| `node scripts/test-worker-queue.mjs` | Memory and mocked BullMQ checks passed for active, waiting, and terminal job states. Live Redis smoke checks were skipped because Redis was not configured for this focused suite. |
| `npm run test:production-compose` | Passed in a fresh isolated deployment with all 20 migrations. A real Redis/BullMQ task was deleted during `exploring`; the API returned `cleanupPending: true`, both output directories were removed after execution, and the org/job-scoped outbox reached `completed`. |

The database test uses a fresh recovery service and discards the queue-local callback to exercise the durable batch path. At this checkpoint it had not killed and restarted the API process during an active worker; the later isolated production Compose acceptance below closes that crash/restart check. Personal per-user storage, historical backfill, reference-site fidelity, and independent Project A review remain open.

### Organization-scoped v2 artifact paths — 2026-11-28

The API already derived `orgId` from authenticated tenant scope and task mirrors stored that organization, but the queue payload dropped it before exploration. The internal v2 payload now carries that server-selected scope through `runPipelineJob` into the exploration writer. New org-owned jobs use `artifacts/<orgId>/<jobId>` and keep their generated project as a sibling; personal and anonymous jobs preserve `artifacts/<jobId>`. Organization and job IDs are validated before directory creation.

Bundle inventory now accepts only a one-segment managed-legacy path with a matching lifecycle marker or a two-segment organization path whose manifest `orgId` matches its directory. The lifecycle status updater applies the same layout check before changing retention. This keeps completion inventory, explicit deletion, and scheduled paired sweeps aligned with the actual on-disk scope.

| Check | Result |
|---|---|
| `node scripts/test-artifact-lifecycle.mjs` | 80/80 passed, including both path layouts, unsafe org rejection, mismatched marker rejection, and org-scoped delete retention. |
| `node scripts/test-managed-artifact-lifecycle.mjs` | 6/6 passed using real local browser exploration for legacy and org-scoped jobs, followed by paired expiry sweeps. |
| `node scripts/test-task-deletion-ledger.mjs` | 20/20 passed against a fresh disposable database with all 19 migrations; the HTTP route stored org-prefixed bundle keys and removed both output trees for completed and active jobs. |
| `npm run test:production-compose` | Passed in a fresh isolated deployment with all 19 migrations. A live Redis/BullMQ worker completed an authenticated org-owned v2 reconstruction at the asserted org path; all three verification stages, four flow cases, and three viewport comparisons passed, and the task produced a non-empty export. A second org-owned task was deleted during `exploring`; the API returned `cleanupPending: true`, and worker completion removed both paired output directories. The test removed only its own containers, volumes, and temporary files. |
| `npm run test:reconstruction` | Reconstruction 14/14, website understanding 79/79, and workspace reconstruction 83/83 passed. |
| `npm run test:phase0-hardening`; `npm run test:security-hardening`; `node scripts/test-worker-queue.mjs` | 96/96, 73/73, and all memory plus mocked BullMQ cleanup checks passed. Live deferred-delete timing passed in the production Compose probe; the focused queue smoke skips live Redis when none is configured. |

Personal jobs are still stored in the legacy shared artifact root, so per-user filesystem scoping remains open. Existing org-owned outputs are not moved or backfilled. Live Redis/BullMQ org-owned reconstruction, deferred-delete timing, durable recovery after loss of the in-memory callback, and API crash/restart recovery during an active worker are verified in isolated Compose. Reference-site fidelity, Project A acceptance, and independent review remain incomplete.

### API crash/restart during active worker — 2026-11-28

The production Compose acceptance now exercises the loss of the API's in-memory QueueEvents cleanup callback. It submits an authenticated organization-owned v2 task through the running API, waits for the separate BullMQ worker to block on a parser-blocking fixture request, then deletes the task and confirms a pending path-free outbox row. It hard-restarts only the API container while the worker and fixture service remain running. After the fresh API becomes ready, the cleanup runner claims the outbox, sees the job still active, and leaves its org-scoped evidence in place.

The test then releases the fixture request. The worker finishes, the restarted API's periodic recovery claims the row again, removes both evidence and generated-project directories, and marks the outbox `completed`. The run passed in a fresh isolated Compose project with all 20 migrations; worker and fixture container IDs remained unchanged across the API restart, and cleanup removed only that project's resources.

To keep the test bounded by the browser's navigation timeout, the harness advances only this disposable row's `next_attempt_at` after restart so the normal periodic recovery loop can retry promptly. This verifies API-process recovery with a live worker in the isolated production stack. It does not verify operator-configured production rollout, personal per-user filesystem isolation, or backfill of historical artifact bundles.

### Personal artifact isolation and registry-loss authorization — 2026-11-28

The initial path probe reproduced an owner-authorized historical artifact lookup that followed a Windows junction from `artifacts/<jobId>` into an external directory. New authenticated personal jobs now use `artifacts/users/<userId>/<jobId>`; the generated project remains a paired sibling within that same user scope. The lifecycle inventory, expiry sweep, paired deletion, export resolver, preview authorization, and regional replication now use the personal scope.

The artifact and replication APIs no longer treat an empty process-local job registry as ownerless when a durable v2 task row exists. They query the row by generated job ID, derive owner and organization from the database, and recheck current organization membership. A persisted personal owner can still read its historical shared-root artifact; foreign and anonymous callers receive the same 404. Without a durable owner row, authenticated lookups stay within the caller's own namespace and cannot use a shared legacy path or replica. The loopback compatibility path remains for ownerless legacy jobs without a persisted v2 owner record.

Path resolution now checks every existing directory component and its real path before reads, writes, deletion, or replica replacement. Delivery rejects symlinked manifest files and entries; export rejects linked files or directories in either the evidence or project tree. Deferred cleanup checks the intermediate `artifacts/users` directory before reading lifecycle metadata or changing retention.

| Check | Result |
|---|---|
| `node scripts/test-artifact-lifecycle.mjs` | 95/95 passed against a disposable PostgreSQL 16 database using the exact `CLONER_TEST_DATABASE=1` and `PGDATABASE=cloner_test_artifact_lifecycle` guard. This includes per-user placement, legacy/org/user junction rejection, export junction rejection, redirected cleanup preservation, and PostgreSQL retention bookkeeping. |
| `node scripts/test-managed-artifact-lifecycle.mjs` | 8/8 passed with real local browser exploration for legacy, organization, and personal artifact paths plus expiry sweeps. |
| `node scripts/test-artifact-replication.mjs` | 94/94 passed with authenticated HTTP checks against isolated PostgreSQL: an unmapped guessed legacy ID is not shared, an owner can recover an owned historical artifact after registry loss, and foreign/anonymous callers are denied. Replica write redirection and linked-file verification also passed. |
| `node scripts/test-task-deletion-ledger.mjs` | 30/30 passed against a fresh tmpfs-backed PostgreSQL 16 database with all 20 migrations, including owner-only artifact, export, and download access after registry loss. |
| `npm run test:phase0-hardening`; `npm run test:security-hardening` | 96/96 and 73/73 passed. |

The lifecycle and replication suites used separate databases inside a disposable PostgreSQL 16 container; the container was stopped and removed, and no application database was used. The lifecycle suite applies `010-tenants.sql` in its isolated fixture so the org-usage query matches the runtime schema. These checks do not backfill historical paths or task rows, and an absent or ambiguous mirror intentionally prevents recovery of a shared legacy artifact. Operator-configured rollout, authorized external reference-site fidelity, Rust migration, and independent post-fix review remain open. Phase 0 hardening continues and Project A remains **not accepted**; production remains **not ready**.

### Personal production lifecycle and preview tenant scope — 2026-11-28

The production preview probe reproduced a tenant-boundary gap for task-store metadata: an authenticated owner with an organization selected could still create or use a preview for the owner's personal task. The preview authorization path now checks the selected tenant against the task metadata when no durable v2 owner record exists. For registered or persisted v2 jobs, the recorded owner scope remains authoritative. The DB-free preview harness was corrected to deny an ownerless artifact whose organization cannot be established from the registry or metadata.

The live production Compose suite passed after the fix. It ran the personal v2 job through the API and Redis/BullMQ worker, verified the user-scoped evidence directory, lifecycle marker, task mirror owner, generated project, and non-empty export, then deleted the task through the API. The deletion receipt recorded two bundles, the cleanup outbox completed with personal scope, and both evidence and project directories were removed. The same run retained passing org reconstruction evidence (three verifier stages, 4/4 flows, 3/3 visual viewports) and passed the existing active-delete and API restart-recovery checks.

`node scripts/test-preview-session-api.mjs` passed 28/28, `npm run test:phase0-hardening` passed 96/96, and `npm run test:production-compose` passed in a fresh isolated seven-service project with all 20 migrations. The acceptance removed only its own containers, volumes, and temporary files. This verifies the tested personal runtime path; it does not migrate historical outputs or prove operator-configured production rollout, authorized reference-site fidelity, broader workload capacity, Rust migration, or independent review.

### Multi-state production reconstruction and semantic fidelity — 2026-11-28

The production Redis/BullMQ fixture now exercises an Overview page with two distinct in-app states, Research and About. Its first run failed visual acceptance because the generator lowered a captured `<strong>` element to `<div>`, leaving one source element unmatched and adding one clone element. The generator's supported-tag set now preserves `<strong>`, and `node scripts/test-layout-fidelity-fixes.mjs` passed its browser-parsed semantic-tag regression along with the existing layout and table checks.

`npm run test:production-compose` passed after that correction in a fresh isolated seven-service deployment with all 20 migrations. The worker recorded the primary page and both in-app states, wrote responsive evidence for the state pages, generated three local pages and a non-empty export, passed all three verification stages and 6/6 flow cases, and measured 9/9 desktop/tablet/mobile page comparisons. The same run also passed the personal user-scoped worker lifecycle and two-bundle deletion receipt, active organization-task cleanup, API restart recovery, preview renderer isolation, and private-target rejection. The fixture avoids a modal state so the live-worker acceptance remains bounded while still checking two navigation transitions.

This expands live production-stack evidence beyond a single synthetic page. It remains one controlled fixture; authorized external reference-site fidelity, broader workload capacity, operator-configured rollout, Rust migration, and independent review are still unverified. Project A remains **not accepted** and production remains **not ready**.

### Preview-copy link containment and fresh acceptance rerun — 2026-11-28

A targeted adversarial review revisited preview source and artifact path containment. The current preview copier skips symbolic links and canonicalizes each regular file before opening it; if a junction is traversed, the file must still resolve inside the canonical project root, and a failed copy removes its partial session directory. Artifact reads use the link-aware resolver, preview project directories validate each artifact ancestor, and deferred personal cleanup validates the intermediate `artifacts/users` path before reading or changing lifecycle metadata. No exploitable cross-owner path was confirmed in this targeted recheck.

The preview-content harness previously covered sensitive filenames and resource limits but did not exercise a directory link to an external tree. It now creates an outside-project sentinel behind a symlink or Windows junction and proves the copied session cannot contain it. `npm run test:isolated-preview` passed: preview content 7/7, isolated renderer 24/24, and preview API 28/28.

A fresh `npm run test:production-compose` run passed in an isolated seven-service project with all 20 migrations. The live Redis/BullMQ worker generated three pages, passed all three verifier stages and 6/6 interaction flows, and measured all 9/9 page-by-viewport comparisons. Personal artifact export and paired deletion, active organization-job cleanup, API restart recovery, preview isolation, and private-target rejection also passed; the harness removed only its own containers, volumes, and temporary files. `npm run test:reconstruction` passed 14/14, 79/79, and 83/83; `node scripts/test-layout-fidelity-fixes.mjs` passed, including the captured `<strong>` semantic regression.

Fresh focused results were `npm run test:phase0-hardening` 104/104, `npm run test:security-hardening` 73/73, `npm run test:multi-route-replay` passed, artifact lifecycle 85/85, and replication 69/69. The lifecycle and replication runs intentionally skipped their PostgreSQL-only sections because the exact disposable-database guard was not enabled for this rerun; their separately recorded guarded PostgreSQL results above remain the database evidence. This targeted recheck does not replace a full independent repository audit or Project A acceptance against an authorized external reference site. Project A remains **not accepted** and production remains **not ready**.

### Private-target exception bound to an IP literal — 2026-11-28

The independent SSRF review found a separate weakness in the exact-URL private-target exception: matching a hostname, path, and query produced a Boolean exemption, after which the request guard accepted any private DNS answer for that hostname. An injected resolver reproduced acceptance of an attacker-chosen private address for the exact allowlisted hostname; no connection to an internal service was attempted.

The scoped exception now accepts only an exact private IP-literal URL. Hostname entries cannot authorize private A/AAAA answers, including mixed public/private answer sets; the browser request guard and pinned egress proxy keep rejecting those answers. Private literals authorized by an exact URL skip DNS and connect to the literal address. The broader `CLONER_ALLOW_PRIVATE_TARGETS=1` remains a separate operator-controlled setting and is absent from the production acceptance API and worker.

The production Compose harness now selects an unused `/24` from the Docker network inventory, gives the fixture a fixed address outside the dynamic allocation range, and confirms the live container address matches the allowlisted IP URL. The API/worker still use an internal network with no fixture ports published.

| Check | Result |
|---|---|
| `npm run test:phase0-hardening` | 104/104 passed, including exact IP-literal acceptance, rejection of an exact hostname exception with injected private DNS, and a proxy assertion that the blocked hostname opens no upstream connection. |
| `node scripts/test-url-guard.mjs` | 50/50 passed. |
| `npm run test:asset-capture-ssrf` | 17/17 passed. |
| `npm run test:production-compose` | Passed in a fresh seven-service project with all 20 migrations. The pinned-IP fixture completed multi-state reconstruction, all three verifier stages, 6/6 flows, 9/9 visual comparisons, personal lifecycle, active deletion, and API restart recovery. Only this test project's resources were removed. |
| `npm run test:security-hardening` | 73/73 passed. |

This closes the hostname-based private-DNS bypass for the scoped fixture exception. Private DNS exceptions now require the separate global opt-in, so operators who intentionally clone private DNS names must treat that as a broad trust setting. The production acceptance uses a private literal within an internal network and is still synthetic; external authorized-reference fidelity, capacity, rollout, Rust migration, and full independent repository review remain open. Project A remains **not accepted** and production remains **not ready**.

### Manifest-derived visual acceptance and restart-probe repair — 2026-11-28

A verifier false-acceptance probe reproduced a passing result when the report claimed six expected comparisons but measured zero. A follow-up adversarial case supplied the same invented page/viewport labels as both expected and measured evidence; matching those self-reported sets also passed. The acceptance evaluator now derives the expected page/viewport identity and dimensions from the source manifest itself. It rejects missing or malformed manifests, duplicate and invented identities, missing configured viewports, incomplete records, failed comparisons, and dimensions that disagree with the source. Production `verifyTask()` reads that manifest through the artifact-path resolver and sends it to the acceptance evaluator.

The live API restart check initially lost its held worker request because the synthetic fixture emitted response headers and then stayed idle longer than the production proxy's 15-second upstream inactivity timeout. The proxy correctly enforced its timeout. The fixture now streams harmless JavaScript comments every five seconds while the parser-blocking script remains held, keeping the request active until the test explicitly releases it. The timeout policy was not raised or bypassed.

| Check | Result |
|---|---|
| `npm run test:verification-acceptance` | 31/31 passed, including zero measurements, failed rows, duplicate/invented identities, omitted manifest viewports, and incorrect dimensions. |
| `node scripts/test-responsive-reconstruction.mjs` | 119/119 passed; two routes each matched the manifest-required desktop, tablet, and mobile comparison set. |
| `npm run test:production-compose` | Passed in a fresh isolated seven-service project with all 20 migrations. The Redis/BullMQ worker generated three pages, passed all three verifier stages and 6/6 flows, and measured 9/9 comparisons. Personal artifact lifecycle, active deletion, private-target rejection, renderer network/resource isolation, and API crash/restart recovery passed. The restarted API deferred cleanup while the worker remained active, then removed the evidence and project directories and completed the outbox after fixture release. Only this test project's containers, volumes, and temporary files were removed. |
| `npm run test:phase0-hardening`; `npm run test:security-hardening` | 104/104 and 73/73 passed. |
| Syntax checks for changed JavaScript files | Passed. |

This closes the manifest-to-report false-acceptance gap covered by these regressions and confirms the restart-recovery path against the unchanged proxy inactivity limit. The production run remains a controlled synthetic fixture, not an authorized external reference-site acceptance. External fidelity, broader workload capacity, operator rollout, historical artifact handling, Rust migration, and independent review remain open. Phase 0 hardening continues; Project A remains **not accepted** and production remains **not ready**.

### Bounded progressive-scroll evidence — 2026-11-28

The v1 capture path already scrolled the document before serialization, but the v2 exploration pipeline took its DOM and style evidence without scrolling. A targeted fixture with an image 1,800 pixels below the top reproduced the gap: its `dom.json` image `src` was null and no matching image response appeared in `network.json`. The fixture's earlier comment claiming the network recorder was detached was stale; source tracing confirmed the recorder was attached before navigation, and the existing network entries were present.

V2 route capture now runs the shared bounded scroll helper before the route screenshot and DOM extraction. It stops at the document bottom or after 8,000 pixels, 40 scroll steps, or a six-second in-page duration, whichever comes first; it restores the original scroll position and records document scope, status, distance, step count, bottom reach, elapsed time, and whether the bounds were hit in the route's manifest entry. A budget with less than eight seconds remaining skips scroll capture and records that limitation. The synthetic gallery's deep image is now resolved and its HTTP 200 response is recorded before reconstruction evidence is written.

| Check | Result |
|---|---|
| Red/green lazy-image probe | Before the pipeline change: `src=null`, no deep-image response. After: deep image loaded and recorded; scroll reached 2,430 px in four steps and about one second. |
| `node scripts/test-exploration-fixtures.mjs` | 82/82 passed across multi-route, SPA, widgets, and lazy-scroll fixtures. The lazy fixture checks source DOM, manifest scroll coverage, initial API evidence, and deep-image response. |
| `node scripts/test-exploration.mjs` | 16/16 passed; three routes, six states, and three interactions. |
| `node scripts/test-responsive-reconstruction.mjs` | 119/119 passed across two routes, three viewports, responsive output, and browser behavior. |
| `npm run test:reconstruction` | Reconstruction 14/14, website understanding 79/79, and workspace reconstruction 83/83 passed. |
| `npm run test:production-compose` | Passed in a fresh isolated seven-service project with all 20 migrations. The worker passed all stages, 6/6 flows, and 9/9 visual comparisons; personal cleanup, active deletion, preview isolation, private-target rejection, and API restart recovery also passed. |
| `npm run test:phase0-hardening`; `npm run test:security-hardening` | 104/104 and 73/73 passed after the scroll change. |

This checkpoint added bounded vertical document-scroll evidence for lazy content on the tested page path. At that point it did not cover nested overflow scrollers or document-level horizontal overflow. The follow-up below closes those fixture gaps; feed interaction beyond the current interaction budget, content beyond configured scroll bounds, and broader fidelity limits remain. A capped or skipped scroll is reported in the manifest rather than represented as complete. External authorized-reference fidelity, broader workload behavior, Rust migration, and independent review remain open; Project A remains **not accepted** and production remains **not ready**.

### Bounded document and nested overflow scroll coverage — 2026-11-28

The shared `autoScroll()` helper originally moved only the document viewport vertically. Synthetic galleries with a horizontally overflowing document and separate `IntersectionObserver` roots inside nested vertical and horizontal galleries reproduced the gaps: far-edge images had no loaded `src`, and their image responses were absent from captured network evidence.

The helper now traverses document-level horizontal overflow as well as vertical scrolling, then scans the live DOM with a bounded `TreeWalker` for rendered nested elements whose computed vertical or horizontal overflow is `auto`, `scroll`, or `overlay`. It visits each nested container once, captures both axes when present, and handles Chromium's RTL `scrollLeft` range at both document and nested levels. Document axes share the page time and step budgets and have bounded per-axis distance; nested axes share the DOM-scan, time, step, container-count, and cumulative-distance limits. Scrolling settles at edges to allow lazy content to load, restores the original document x/y and nested `scrollLeft`/`scrollTop` positions plus exact inline scroll styles, and reports axis-specific `detected`, `visited`, `skipped`, distance, steps, completion, scan count, scan cap, and overall completion. A node-scan cap or skipped/incomplete axis makes coverage incomplete and marks the scroll result capped. The scan does not materialize an unbounded `querySelectorAll("*")` result before applying its node limit.

| Check | Result |
|---|---|
| `npm run test:exploration` | Passed 16/16 pipeline smoke checks and 101/101 fixture checks. The lazy-scroll manifest reports complete document horizontal, nested vertical, LTR, and RTL coverage; far-edge document and nested gallery images load before DOM extraction and appear in network evidence. |
| Document and nested bounds regressions | The fixtures confirm document-axis distance caps, RTL traversal, x/y and style restoration, container/node-scan caps, dual-axis container accounting, and independent vertical/horizontal completion. The focused bounds-only mode passed 9/9. |
| `node scripts/test-exploration.mjs` | 16/16 passed; the main exploration smoke flow recorded three routes, six states, and three interactions. |
| `npm run test:reconstruction` | Reconstruction 14/14, website understanding 79/79, and workspace reconstruction 83/83 passed. |
| `npm run test:production-compose` | Passed after the change in a fresh isolated project with all 20 migrations, worker reconstruction and export, three passing verifier stages, 6/6 flows, 9/9 visual comparisons, preview isolation, private-target rejection, and API restart recovery. Only this run's resources were removed. |
| JavaScript syntax and whitespace checks | `node --check src/browser.js`, `node --check scripts/test-exploration-fixtures.mjs`, and `git diff --check` passed. |

This closes bounded document-level and nested vertical/horizontal overflow coverage for the tested synthetic galleries and makes the configured scan/container limits visible in evidence. It does not cover content beyond configured document-axis or 8,000-pixel cumulative nested-distance bounds, zero-layout or CSS-hidden scrollers, or content the DOM does not expose during the bounded scan. Authorized reference-site fidelity, broader workload behavior, Rust migration, and independent review remain open; Project A remains **not accepted** and production remains **not ready**.

### Source-derived interaction replay coverage — 2026-11-28

The flow runner capped each page at 12 replay triggers and each run at 12 flows without recording how many source interactions those limits omitted. Acceptance only inspected generated cases, so a passing subset could appear complete. The evidence loader also dropped manifest pages whose generated clone file was missing, hiding their recorded interaction count.

The runner now carries each manifest page's recorded interaction count and captured trigger count into a coverage record. It reports expected, generated, and omitted flow and replay-case totals, including source interactions whose clone page was not generated. Trigger marks are deduplicated by page and trigger ID before replay, and acceptance rejects repeated flow, case, or source-replay identities. A passing replay must include evidence detail. The gate checks totals against the flow/case records and independent minimum counts from the source manifest. Missing, malformed, inconsistent, underreported, duplicate, evidence-free, or incomplete coverage blocks acceptance. The 12-flow and 12-trigger bounds remain; hitting either now produces an explicit acceptance limitation.

| Check | Result |
|---|---|
| `npm run test:flow-matrix` | 24/24 passed. A synthetic 13-page/25-interaction plan hit both caps, reported 12 generated flows/23 replay cases and 1 omitted flow/2 omitted replay cases, and remained unacceptable even when every generated case was marked passed. A duplicate-trigger repro that previously claimed 2/2 complete now produces one replay and one omission. Missing clone-page evidence also remains counted as omitted. |
| `npm run test:verification-acceptance` | 36/36 passed, including missing, inconsistent, underreported, duplicate, evidence-free, and incomplete source-coverage accounting. |
| `node scripts/test-responsive-reconstruction.mjs` | 119/119 passed. |
| `npm run test:reconstruction` | Reconstruction 14/14, website understanding 79/79, and workspace reconstruction 83/83 passed. |
| `npm run test:production-compose` | Passed in an isolated seven-service project with all 20 migrations. The live worker generated three pages, passed all three verifier stages, all 6 replay cases, and all 9 visual comparisons; the production assertion confirmed zero omitted source flows or replay cases. Personal lifecycle, active deletion, preview isolation, private-target rejection, and API restart recovery also passed. The harness removed only its isolated resources. |

This closes silent acceptance of the flow runner's configured caps for the manifest/DOM evidence represented by the current runner. It does not make the caps unlimited: runs exceeding 12 flows or 12 triggers on a page now remain incomplete and fail the gate. The evidence is still from controlled synthetic fixtures; authorized external reference-site fidelity, broader workload capacity, Rust migration, and independent three-pass review remain open. Project A remains **not accepted** and production remains **not ready**.

### Browser-pool acquisition and release races — 2026-11-28

The production worker acceptance once failed while a personal clone called `browserContext.newPage()`, reporting that the context had already closed. The pool source exposed a release race: `releaseLease()` removed its active lease before awaiting browser-memory sampling and deciding whether to recycle the browser. A new job could claim that browser during the await and then be terminated by the preceding job's recycle. A separate real-browser probe showed that four simultaneous acquisitions with `maxBrowsers: 1` launched four browsers because in-progress launches were not counted.

The pool now reserves browser capacity before asynchronous launches, reserves idle browser records while contexts are being created or handed to waiters, serves only one active lease per browser, and keeps a lease registered through page cleanup, memory sampling, and recycle decisions. Parked-context counts remain bounded, acquisition setup is considered during pool close and idle sweeping, and a context whose browser disconnects during setup is closed and rejected.

| Check | Result |
|---|---|
| `npm run test:browser-pool` | 70/70 passed. New real-browser regressions confirm four concurrent requests with a one-browser cap launch one browser, a delayed memory sample keeps the prior lease active until release completes, a queued request reuses its matching warm context, and a waiter launches a replacement after recycle. |
| `npm run test:reconstruction` | Reconstruction 14/14, website understanding 79/79, workspace reconstruction 83/83 passed. |
| `npm run test:flow-matrix`; `npm run test:verification-acceptance` | 24/24 and 36/36 passed. |
| `node scripts/test-responsive-reconstruction.mjs` | 119/119 passed. |
| `npm run test:phase0-hardening`; `npm run test:security-hardening` | 104/104 and 73/73 passed. |
| `npm run test:production-compose` | Passed in a fresh isolated seven-service deployment with all 20 migrations. Organization and personal Redis/BullMQ clones completed; all three verifier stages passed, with 6/6 flows and 9/9 visual comparisons. Personal and active deletion, preview isolation, private-target rejection, and API restart recovery also passed. The harness removed only its isolated resources. |

The fixed worker run provides evidence that the observed `newPage()` failure did not recur in the tested Compose path; it does not prove the race was the sole possible cause of the original failure. Broader worker concurrency and memory-pressure testing remain open. This is still synthetic fixture acceptance, not authorized external-reference fidelity; Rust migration, operator rollout, and independent three-pass review remain outstanding. Project A remains **not accepted** and production remains **not ready**.

### Disabled-account API-key enforcement — 2026-11-28

The session-token policy already rejected users whose status was not `active`, but the adjacent API-key validator queried only `api_keys`. A database-backed regression reproduced the gap: a newly issued, unrevoked, unexpired key still received HTTP 200 from a protected route after its owner was marked disabled.

`validateKey()` now joins the owner row and accepts the key only when the current account status is `active`. The regression creates a valid API key, disables its owner in PostgreSQL, and exercises the protected HTTP route to ensure the key receives 401. The check ran against a disposable PostgreSQL 16 container backed only by tmpfs; the container was removed after testing.

| Check | Result |
|---|---|
| Red reproduction | `npm run test:api-keys`: 38/39 checks; the disabled account's key still returned HTTP 200. |
| Green regression | `npm run test:api-keys`: 39/39 checks; the same key returned HTTP 401 after the status change. |

This closes disabled-owner API-key acceptance for the tested key-protected route. It does not revoke stored keys when account status changes; keys are rejected while the owner is non-active. Production status-change workflows and broader API-key authorization remain subject to their own integration checks.

### Tracked browser session captures — 2026-11-28

Git metadata shows six files named as cookie, local-storage, and session-storage captures were added together with QA and Tradovate probe scripts in commit `658da69` (`2026-11-13`) and are reachable from both `master` and `origin/master`. The adjacent authenticated Tradovate QA report documents a real logged-in run and explains that the site's authentication token was stored in `sessionStorage`; the capture implementation also persists browser storage state. An independent review rated the likelihood that the committed files contain sensitive authentication state at 8/10. Their contents were not opened or scanned, so the precise contents, account ownership, and current session validity remain unknown. **Severity: High if any captured session is still replayable.**

The six paths have been removed from the Git index while their working-copy files remain present. Focused `.gitignore` rules now match cookie and web-storage capture names under `tmp-qa`, preventing those local snapshots from being added again by default. This protects future commits from these names but does not remove the snapshots from existing Git history or other clones.

A separate metadata-only inventory found eight additional local session snapshots (four browser storage-state files and four session-storage sidecars) in the ignored `artifacts/tradovate-live-capture/evidence` directory, plus two cookie/storage exports in ignored `output/`; these files were last written on November 8, 2026. Their contents were not read, copied, or deleted. The relevant QA scripts previously wrote new session exports as plaintext and loaded them directly. They now write encrypted, purpose-bound credential envelopes under `output/private-session`, where the existing credential-file helper applies restrictive directory ACLs. Readers prefer those protected paths; automatic legacy fallback and plaintext session imports now require the exact development-only opt-in `CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT=1`. Production startup rejects that flag. `src/browser.js::loadCookies()` decrypts protected cookie files and still accepts plaintext JSON/Netscape input when a path is explicitly supplied to the CLI.

| Check | Result |
|---|---|
| Git metadata and exact-name source search | Six tracked capture paths found in a commit reachable from `master` and `origin/master`; no exact-name use found outside the capture files. |
| Local preservation and ignore rules | All six working-copy paths still exist; each matches a focused ignore rule. |
| New QA session writes | Encrypted in a dedicated private directory; missing or invalid encryption keys fail closed before browser launch. |
| Credential verification | `npm run test:credential-files` passed 12 core checks plus the encrypted capture-file and cookie-loader checks; `npm run test:security-hardening` passed 73/73; `npm run test:phase0-hardening` passed 104/104; changed JavaScript files passed `node --check`. |
| Secret contents or live validity | Capture contents were not inspected; present replayability is unknown. |

The existing ignored local snapshots remain plaintext; their permissions and validity were not tested. Treat both the local and historical snapshots as potentially sensitive session material until the account/service owner invalidates any associated Tradovate sessions or tokens. A coordinated history rewrite would be required to remove historical copies from the remote and other clones; no history rewrite, force-push, local-snapshot deletion, or credential revocation was performed. This finding is not considered fully remediated.

### Development-only legacy credential import gate — 2026-11-28

The source trace found that several local QA workflows automatically selected old plaintext cookie, storage-state, and session-storage files when their protected replacements were absent. The exploration pipeline also permitted plaintext session reuse, and one live-clone script passed an automatically selected cookie path to the CLI cookie loader. Those paths could consume existing local snapshots without an affirmative import choice.

Legacy imports through the shared script helper and prior-job artifact session reuse now require `CLONER_ALLOW_PLAINTEXT_CREDENTIAL_IMPORT=1` with `NODE_ENV` unset, `development`, or `test`. The production environment validator requires the exact flag value and rejects enabling it in production. The helper applies the gate only after determining that a file is plaintext, so encrypted session reuse continues to work in production. `preferredCredentialFile()` refuses an automatic legacy fallback unless that gate is open. A plaintext session rejected by the exploration reuse path is caught by the existing reuse handler and proceeds to the normal fresh-login path. The explicit CLI cookie-file path remains available. The platform task loader now uses the same actual-plaintext gate and rewrites legacy task credentials only after an opted-in read.

| Check | Result |
|---|---|
| `npm run test:credential-files` | Passed 12 core credential-file checks and the gated-import/cookie-loader regressions. |
| `npm run test:credential-envelope` | Passed 21 checks, including production rejection of the opt-in. |
| `npm run test:deployment` | 27 passed, 0 failed, 2 skipped because Redis was unavailable for worker boot/shutdown; runtime image, API, migrations, and readiness checks passed. |
| `npm run test:production-compose` | Passed on the final worktree with the flag unset: 20 migrations, live Redis/BullMQ reconstruction, all verifier stages, 6/6 flows, 9/9 visual comparisons, personal artifact cleanup, and API restart recovery. |

This closes silent automatic plaintext fallback for the tested helper paths. It does not inspect, encrypt, delete, revoke, or remove the local snapshots from Git history; explicit CLI file selection remains an intentional user-selected import path. Production key rollout, legacy snapshot disposition, session revocation, and historical cleanup remain open, so the credential-handling gate is still in progress.

### WebRTC disabled in the server-managed preview renderer — 2026-11-28

The direct browser-boundary probe above was extended to the server-managed renderer. Before the fix, a preview page in a host-network renderer could access `RTCPeerConnection`: the existing Chromium `disable_non_proxied_udp` policy stopped the loopback STUN UDP probe, but the local TURN-over-TCP fixture still received two connections and 196 bytes. This confirmed that the UDP policy alone did not contain WebRTC egress.

The renderer now installs a context init script that makes both `RTCPeerConnection` and `webkitRTCPeerConnection` unavailable, non-writable, and non-configurable before imported page scripts execute. Session creation checks that the APIs are absent and fails closed if the check fails. A dedicated renderer fixture attempts both loopback STUN and TURN while checking the page-visible APIs; the host-mode renderer now exposes neither API and sends no probe packets or TCP bytes.

| Check | Result |
|---|---|
| Red reproduction | Before the renderer change, its page title was `WebRTC exposed`; the TURN fixture saw 2 TCP connections and 196 bytes. STUN UDP was already blocked by the Chromium flag. |
| `node scripts/test-isolated-preview-renderer.mjs` | 29/29 passed, including unavailable WebRTC APIs and zero STUN/TURN fixture traffic. |
| `npm run test:isolated-preview` | 64/64 passed across content-copy, renderer, and preview API suites (7 + 29 + 28). |
| `npm run test:production-compose` | Passed in a fresh isolated project with all 20 migrations, worker reconstruction, preview relay, and a renderer running under the production `network_mode: none` boundary. |
| `npm run test:preview-egress` | 8/8 passed as a negative control: its deliberately direct, sandboxed iframe fixture still reproduces external HTTP navigation and STUN/TURN outside CSP and HTTP routing. This fixture is not the current product preview path. |

The platform and CLI viewers now display renderer-produced JPEG frames and relay bounded input; project HTML is no longer served as executable content to the user's browser. The negative-control result remains a warning against restoring that raw iframe path. Hiding WebRTC APIs in the host-mode renderer is defense in depth, not an OS network boundary: production zero-egress claims still depend on the renderer's container network isolation, and other browser egress channels or hostile resource combinations remain open test areas. Project A acceptance remains unmet.

### Production session-cookie transport attribute — 2026-11-28

The platform login and logout handlers issued and cleared `cloner_session` without the `Secure` attribute. The shared cookie builder now adds `Secure` whenever `NODE_ENV=production`, and uses the same rule for expiration; local, development, and test modes retain their existing HTTP-compatible behavior. The seven-day cookie lifetime is now sourced from the same constant used by database session creation, and the builder rejects values that do not match the generated 64-character hexadecimal token format.

| Check | Result |
|---|---|
| `npm run test:auth-session-cookie` | Passed production set/clear, local-mode compatibility, TTL, and token-header-injection checks. |
| `npm run test:auth-service-session-policy` | Passed active, disabled, suspended, and missing-session policy checks. |
| `node --check` for the changed auth/server/test files | Passed. |
| `git diff --check` | Passed; Git emitted only existing LF-to-CRLF normalization notices for dirty working-tree files. |

This verifies the cookie attribute policy in the shared serializer used by both login and logout. The production Compose template still publishes the API over HTTP and contains no TLS terminator. Operators must provide HTTPS termination and prevent direct unencrypted exposure; the cookie flag does not encrypt the login response or Bearer token on a plaintext connection. No end-to-end TLS deployment was exercised, so production transport readiness remains open.

### Credential import gate applies only to plaintext — 2026-11-28

A production-mode red probe showed that the legacy-import wrapper rejected encrypted storage-state files before decrypting them, while the v1 task loader could silently read and rewrap a plaintext task file. The reader now decrypts recognized envelopes first and invokes the development/test opt-in only before returning plaintext. The task loader uses that guarded path, preserving encrypted production reads and refusing legacy plaintext without the flag.

| Check | Result |
|---|---|
| Red reproduction | The production-mode wrapper rejected an encrypted state with the legacy-import error; the production-mode v1 task loader rewrapped a synthetic plaintext file. |
| `npm run test:credential-files` | Passed 13 core checks plus the capture-file suite. Production encrypted reads pass; plaintext task reads fail without modifying source bytes and rewrap only with the opt-in. |
| `npm run test:credential-envelope` | 21/21 passed. |
| `npm run test:exploration` | 16/16 pipeline smoke checks and 101/101 fixtures passed. |
| `npm run test:phase0-hardening`; `npm run test:security-hardening` | 104/104 and 73/73 passed after the credential changes. |

This restores protected session reuse in production and blocks automatic plaintext task migration there. Existing local and historical snapshots remain untouched; production key rollout, coordinated session revocation, and historical cleanup remain open.

### Production credential purge-on-completion requirement — 2026-11-28

The production API previously treated `PURGE_CREDS_ON_DONE` as a non-fatal warning, allowing v1 task credentials to remain in `platform-data/<task>/private` until export. Production API validation now requires the exact value `PURGE_CREDS_ON_DONE=1`; unset or other values fail before service startup. Production Compose sets the value explicitly, and the Kubernetes ConfigMap already declares it. Local development can still choose another value.

| Check | Result |
|---|---|
| `npm run test:deployment` | 30 passed, 0 failed, 2 skipped because Redis was unavailable for worker boot/shutdown. It validated the production API, built the runtime image, and applied all 20 migrations to a disposable database, which was dropped after the test. |
| `npm run test:credential-files` | 13 core checks plus the encrypted capture-file suite passed; v1 task cookie and storage files are removed on both `done` and `error`. |
| `npm run test:k8s` | 229 passed, 0 failed, 1 skipped because the configured local Kubernetes API server was unreachable. |
| `npm run test:production-compose` | Passed in a fresh isolated seven-service production project with all 20 migrations. Organization and personal reconstruction completed; all verifier stages, 6/6 interaction cases, and 9/9 visual comparisons passed. Active deletion, renderer isolation, private-target rejection, API restart recovery, and test-owned resource cleanup passed. |

The enforced setting covers the v1 task credential directory. V2 artifacts still follow their export, lifecycle, and retention policies. This Compose run verifies the setting in the production API/worker path but does not validate an external TLS terminator or deployment-specific key management; production key rollout and historical plaintext disposition remain open.

### Production launcher, logout, and HTTP bind follow-up — 2026-11-28

An independent static review found that the production API's new purge requirement was checked by Compose but could be bypassed by direct `startPlatform()` callers. It also found that `/api/auth/logout` accepted only a bearer header, so a valid cookie-only browser session could not be revoked through that endpoint. The production API port was published on all host interfaces over HTTP, and the Compose acceptance harness had silently rewritten that bind to loopback, so its earlier run did not verify the checked-in production exposure. The review also identified a stale encryption-test fixture that still expected production startup to pass without the newly mandatory purge setting.

`startPlatform()` now calls the production API environment validator before database migration, covering native and direct callers. Cookie-only logout now requires a same-origin `Origin`, revokes only the cookie's validated session, and clears stale cookies idempotently; a presented bearer header remains authoritative and is never downgraded to a cookie. Production Compose publishes HTTP on `127.0.0.1`, and its acceptance harness no longer rewrites the mapping. The live test checks the effective container port binding and requires Docker Engine 28.0.0 or newer for this loopback-publishing boundary. Kubernetes deployment guidance now requires TLS-terminating public ingress.

| Check | Result |
|---|---|
| `npm run test:deployment` | 36 passed, 0 failed, 2 skipped because Redis was unavailable. It validated the loopback Compose mapping, built and exercised the production image and zero-egress renderer, applied all 20 migrations to a disposable database, verified production `Secure` login cookies, same-origin cookie-only logout, rejection without `Origin`, no bearer-to-cookie downgrade, and bearer logout. The disposable database was dropped. |
| `npm run test:startup-readiness` | Passed; a direct production `startPlatform()` call without `PURGE_CREDS_ON_DONE=1` was rejected before migration or listening. The existing liveness/readiness check with an unreachable database also passed. |
| `npm run test:credential-envelope` | 21/21 passed after adding the required purge setting to its valid production fixture. |
| `npm run test:credential-files` | 13/13 core credential checks and the encrypted capture-file checks passed, including v1 private-file purge on `done` and `error`. |
| `npm run test:auth-session-cookie` | Passed. |
| `npm run test:phase0-hardening`; `npm run test:security-hardening` | 104/104 and 73/73 passed after the integration changes. |
| `npm run test:production-compose` | Passed on Docker Engine 29.5.3 in a fresh isolated seven-service project: all 20 migrations, actual loopback-only API publication, internal network, renderer egress/resource limits, organization and personal reconstruction, all verifier stages, 6/6 interactions, 9/9 visual comparisons, deletion and API restart recovery. The harness removed only its own project resources. |
| Syntax and whitespace checks | `node --check` passed for changed server/test files; `git diff --check` passed with existing repository line-ending normalization notices. |

These changes close the tested native-startup bypass, cookie-only logout gap, and unintended host-wide HTTP publication. They do not provide TLS termination: public deployments still need an operator-managed HTTPS proxy, and the external proxy configuration was not exercised. Production encryption-key rollout, legacy credential disposition and revocation, reference-site acceptance, workload capacity, Rust migration, and independent full-scope review remain open.

### Reconstruction capability claims and scaffold labeling — 2026-11-28

A source-to-document comparison found that the README described URL output as “exact by construction” and the MHTML capture as “pixel-exact,” while the implementation serializes a bounded browser capture, strips source scripts, and only wires recorded interactions. Capture coverage is limited by routes, states, assets, time/resource bounds, and browser serialization. The scaffold generator also presented a starter shell with a documentation list of captured interactions as if it preserved the source application's implementation.

The README now distinguishes browser evidence, static frontend reconstruction, recorded interaction replay, optional vision polish, and unavailable server-side behavior. It states MHTML is best-effort and can vary across environments, and that image/video outputs are model-generated drafts. Generated export copy and the visual-report artifact label now call MHTML a Chromium reference capture. Scaffold comments and generated descriptions explain that the starter shell is selected from detected framework metadata and interaction evidence, but does not port source code or implement the listed interactions.

| Check | Result |
|---|---|
| Source-to-copy trace | Confirmed through `src/cli.js`, `src/browser.js::capturePage/serializeEnhanced`, `src/cloneUrl.js`, `src/cloneVideo.js`, `scripts/gen-scaffold.mjs`, and generated export text in `src/platform/exporter.js`. |
| `node --check` | Passed for all seven changed JavaScript modules: browser capture, URL/video CLI paths, exporter, visual report, and scaffold generator. |
| `git diff --check` and product-copy claim scan | Passed for the reviewed files; no remaining exact-by-construction or pixel-exact claims were found. Git emitted only existing line-ending normalization notices. |
| Generated scaffold verification | The isolated synthetic fixture passed eight React/Vue content-safety checks and fresh Vite production builds using a temporary npm cache with lifecycle scripts disabled. The red-green probe fails against the baseline generator and passes against the hardened one. Test-owned temporary outputs and dependency caches were removed; a registry/package security audit was not part of this check. |

This corrects product and generated-document claims; it does not increase capture coverage or reconstruction fidelity. Project A reference-site acceptance, broader workload measurements, and independent full-scope review remain open.

### Generated scaffold handling of captured evidence — 2026-11-28

The scaffold generator copied values derived from captured page metadata, interaction labels, panel text, and design tokens into HTML, JSX, Vue templates, Markdown, and CSS. These values are untrusted browser evidence. A hostile title or label could break generated markup/source, an interaction label ending in a quote could escape a JSX key, and a CSS token containing a declaration boundary or remote-resource function could add unintended rules or network references.

The generator now bounds and escapes text for its HTML, JSX/Vue, and Markdown contexts; derives JSX keys from alphanumeric identifiers; and rejects CSS token values containing declaration boundaries, control characters, comments, import directives, or resource-loading functions, substituting safe defaults. The package description was also changed from “pixel-faithful” to evidence-based reconstruction wording.

| Check | Result |
|---|---|
| Red-green reproduction | The new regression failed against `HEAD:scripts/gen-scaffold.mjs` on hostile URL metadata, then passed against the hardened generator. |
| `npm run test:gen-scaffold` | 6/6 synthetic React/Vue checks passed for HTML title escaping, JSX text/key safety, Vue text output, Markdown, and CSS token rejection. |
| `CLONER_SCAFFOLD_BUILD=1 npm run test:gen-scaffold` | 8/8 checks passed, including real production builds for generated React and Vue scaffolds. Dependencies were installed into a test-owned temporary cache with lifecycle scripts disabled; generated outputs and the cache were removed by the fixture. No package advisory audit was performed. |
| Syntax, manifest, and copy checks | `node --check` passed for the generator and test; `package.json` parsed and contains the test entry; the reviewed product-copy scan found no exact-by-construction, pixel-exact, pixel-faithful, or “ground truth” claims. `git diff --check` passed with existing line-ending normalization notices. |

This prevents the tested captured values from altering scaffold source contexts and confirms both generated framework variants compile. It does not establish safety for every generated artifact path, visual fidelity, source-site behavior coverage, dependency supply-chain integrity, or authorized reference-site acceptance. Project A remains **not accepted** and production remains **not ready**.

### Executable navigation schemes in reconstructed HTML — 2026-11-28

`renderNode()` escaped captured anchor URLs for HTML syntax but emitted their schemes unchanged. A direct probe passed `javascript:alert(document.domain)` as captured anchor evidence and observed the executable URL in the generated page. Case variation and control-character obfuscation were not filtered at that boundary, and `data:`, `vbscript:`, and `file:` navigation were also accepted.

The renderer now parses each captured URL against a fixed HTTPS base and preserves only `http:`, `https:`, `mailto:`, and `tel:` schemes. Relative, fragment, and query navigation resolve through the same safe HTTP(S) base; unsupported or malformed schemes become `href="#"` before normal route rewriting.

| Check | Result |
|---|---|
| Red reproduction | `node scripts/test-generated-link-schemes.mjs` failed against the old renderer and printed the emitted `javascript:` anchor. |
| Focused scheme test | `node scripts/test-generated-link-schemes.mjs` passed 11/11: six executable/local-resource cases were replaced with `#`, and five supported navigation forms remained. |
| Reconstruction regression | `node scripts/test-reconstruction.mjs` passed 14/14 after the renderer change, including multi-page route rewriting and generated output validation. |
| Syntax and integration | `node --check src/reconstruction/generation/project-generator.js` passed. The new focused test is registered in `npm run test:reconstruction` and has its own `npm run test:generated-link-schemes` entry. |

This closes executable navigation schemes for anchors emitted by the tested static renderer. It does not block ordinary external HTTP(S) navigation or establish safety of every generated CSS, framework, image, or runtime path. Project A acceptance remains unmet and production remains **not ready**.

### Framework export title handling and fidelity language — 2026-11-28

The secondary React/Vue emitter inserted its `originalUrl` argument directly inside the generated HTML `<title>` and repeated “same pixels” language in generated README copy and implementation comments. The shared image/video model prompt also directed the model to produce “pixel-faithful, production-quality” output despite bounded reference evidence.

The emitter now HTML-escapes and bounds title text, Markdown-escapes generated README metadata, and describes the framework project as a reuse of static markup/styles whose rendering should be compared against captured references. Framework comments no longer promise pixel parity. The shared image/video generation prompt now asks for an evidence-supported approximation, excludes unseen content and unobserved backend behavior, and requests that coverage limits be stated in the generated brief.

| Check | Result |
|---|---|
| Red reproduction | The new framework-output test failed against `HEAD:src/reconstruction/generation/framework.js` on hostile URL metadata. |
| `node scripts/test-framework-emitter-output.mjs` | 4/4 React/Vue checks passed for escaped HTML titles, safe README metadata, and qualified fidelity language. |
| `CLONER_FRAMEWORK_EMITTER_BUILD=1 npm run test:framework-emitter-output` | 6/6 passed, including fresh React and Vue production builds using the test-owned npm cache with lifecycle scripts disabled. The fixture and cache were removed. |
| Prompt and source syntax | `node --check` passed for the framework emitter and generation prompt module. No external model call was made. |

These checks verify output escaping and successful builds for the generated framework shells. They do not verify visual parity, reconstructed interaction behavior, model responses, or dependency advisories. Project A remains **not accepted** and production remains **not ready**.

### Recorded interaction overlay replay sanitization — 2026-11-28

Captured interaction records can include an overlay or module copied from the source page’s `outerHTML`. The runtime replay path assigned this untrusted string to `innerHTML`. A real Chromium probe reproduced script execution using captured event handlers and nested active content, and confirmed that an external image reference could make a network request during replay.

Replay now parses the evidence into an inert template, removes active elements and execution-capable attributes, restricts anchor schemes, and filters resource-bearing attributes and inline CSS URLs. It retains safe local captured assets under the generated project’s `assets/` paths and raster data images. Remote resources in recorded overlays are removed, so some overlay visuals may be incomplete when the corresponding asset was not captured locally.

The same browser pass found two adjacent paths. A replayed form with its captured destination removed still default-submitted field values to the clone’s current URL. Also, malformed stored panel coordinates interpolated into `cssText` and caused an external CSS request. Replay now cancels form submission inside overlays and modules, and applies only finite, range-bounded numeric values to panel positions and dimensions.

| Check | Result |
|---|---|
| Browser red reproduction | Chromium executed a captured `onerror` handler and observed an external request before the fix. The fixture also included SVG events, nested documents, script content, and executable links. |
| Form-submit red reproduction | The focused browser test observed `/?replay=submitted` after clicking a captured form before the submit guard was added. |
| Geometry red reproduction | The focused browser test observed a request to `attacker.invalid/box.png` from a malformed overlay coordinate before numeric validation. |
| Focused sanitizer regression | `npm run test:interaction-replay-sanitization` passed after hardening, including escaped CSS `url()` and malformed overlay/module geometry. It confirms that script execution, attacker-controlled requests, replay-form navigation, and geometry-driven CSS injection are blocked while a local captured image remains available. |
| Security and replay integration | Fresh `npm run test:security-hardening` passed 73/73 plus the Chromium replay sanitizer/form test; `node scripts/test-interaction-matching.mjs` passed 20/20, and `npm run test:multi-route-replay` passed for scoped dialogs and an unrecorded route. |
| Runtime robustness | `npm run test:runtime-robustness` passed 23/23 in Chromium. The fixture now supplies a `missing.html`-scoped interaction for its missing-assets page, so the test exercises the intended asset failure rather than being rejected first by page scoping. Firefox and WebKit were skipped because their Playwright browsers are not installed. |
| Reconstruction integration | `npm run test:reconstruction` passed 14/14, 11/11 generated-link checks, 4/4 framework-emitter checks, 79/79 website-understanding checks, and 83/83 workspace reconstruction checks. |

This closes the demonstrated raw-HTML execution, replay-form submission, stored-geometry CSS injection, and remote-resource paths in interaction-overlay replay for the tested Chromium cases. It is not a general proof that every browser parser edge case or runtime path is safe, and it does not address other trust boundaries, complete visual fidelity, or production rollout requirements. Project A remains **not accepted** and production remains **not ready**.

### Website Intelligence artifact rendering — 2026-11-28

The platform’s Website Intelligence view reads generated manifests, blueprints, exploration summaries, and design tokens from job artifacts. Several values were interpolated into `innerHTML` without escaping, including coverage counts, metrics, token font sizes, radii, and generic key/value pairs. A Chromium test supplied a hostile artifact value and observed its `onerror` handler execute in the platform origin. Color tokens were also placed directly into an inline CSS declaration, so HTML escaping alone would not have protected the style context.

The page now escapes both labels and values in its generic key/value renderer, escapes the direct coverage and typography fields, handles malformed page-count/warning shapes, and only applies token colors through the CSSOM after `CSS.supports("background-color", value)` accepts them. A local browser test serves adversarial artifact JSON through the real UI route and watches both script execution and outbound requests.

| Check | Result |
|---|---|
| Browser red reproduction | The first run of `node scripts/test-platform-ui-artifact-sanitization.mjs` failed because the injected artifact handler set `window.__artifactXss`. |
| Focused UI artifact regression | The same test passed after the renderer change: no injected elements, script execution, or attacker-host request; hostile values remain visible as escaped text. |
| Security suite | `npm run test:security-hardening` passed 73/73 existing checks plus the interaction-replay and platform-artifact browser regressions. |
| Existing standalone UI pages | `node scripts/test-platform-ui-pages.mjs` passed 30/30 across blueprint, reconstruction, comparison, and final pages. |
| Syntax and whitespace | Changed JavaScript passed `node --check`; `package.json` parsed; focused `git diff --check` and trailing-whitespace scans passed. |

This closes the demonstrated artifact-to-Website-Intelligence XSS path and the tested token-color CSS injection path. The remaining UI `innerHTML` sites still need source tracing and adversarial coverage; the broader platform, artifact authorization, and production acceptance are not thereby verified. Project A remains **not accepted** and production remains **not ready**.

### Live Exploration and Projects dashboard artifact counts — 2026-11-28

Extending the same hostile-artifact browser fixture to the other hash-routed pages found two more markup sinks. Live Exploration inserted `routesExplored`, `routesDiscovered`, and `statesRecorded` directly into its coverage row. The Projects dashboard copied `job.manifest.pages` into an HTML table cell for active jobs. The browser regression separately reproduced event-handler execution on both routes.

Live Exploration now escapes coverage values, bounds its computed percentage, and accepts only an array for page entries. The dashboard computes progress only from finite counts and derives a page count only from a finite nonnegative number or an array length, so arbitrary page metadata is never treated as markup.

`node scripts/test-platform-ui-artifact-sanitization.mjs` now visits Website Intelligence, Live Exploration, and Projects using the real hash routes with hostile API/artifact fixtures; all three render the values without executing markup or requesting the attacker host. The test is part of `npm run test:security-hardening`. Platform UI sink review remains incomplete; Project A is still **not accepted** and production is **not ready**.

### Platform-generated navigation and new-window links — 2026-11-28

The final GitHub publish result treated an API-provided `html_url` as safe after only HTML-attribute escaping and opened it in a new tab without opener isolation. The standalone-page browser fixture returned `javascript:window.opener.__publishXss=1`; the rendered link retained that executable scheme and the regression failed. The Final page now links only absolute HTTPS URLs, displays rejected values as escaped text, caps the displayed URL length, and adds `noopener noreferrer`. Other platform links that open a new browsing context now also include both protections. The v1 dashboard and exploration links use the server’s `/preview/:id` authorization-and-redirect route again.

`node scripts/test-platform-ui-pages.mjs` passed 32/32, including malicious publish URL rejection and opener/referrer checks. `node scripts/test-platform-ui-shell.mjs` passed, including both guarded legacy-preview link checks. The standalone-page regression is registered in `npm run test:security-hardening`; its suite run is recorded below.

### Artifact, generated-CSS, and shadow-DOM boundaries — 2026-11-29

The artifact loader joined manifest `pageId` values into evidence paths and used `file.startsWith(dir)` as its containment test. A filesystem fixture reproduced sibling-prefix traversal: `../../artifacts-outside` caused `loadArtifacts()` to read a sibling `dom.json` and return a screenshot reference because the sibling path still began with the artifact directory string. A directory junction under `pages/` also passed lexical containment and exposed sibling JSON and screenshots. The same asset manifest feeds `reconstruction-pipeline.js`, which passes `localPath` into `project-generator.js` for path resolution and file copying; a red test confirmed traversal and junction asset paths were forwarded to that boundary.

The loader now accepts only bounded alphanumeric, underscore, and hyphen page IDs, uses `path.relative()` plus real-path checks on existing ancestors for evidence and captured assets, and omits outside-root asset paths from reconstruction inputs. It also classifies malformed manifest, page, warning, and asset-entry shapes rather than crashing. Safe captured asset paths remain available.

The legacy capture serializer had an adjacent HTML-tree gap. It copied open shadow markup into declarative `<template shadowrootmode="open">` nodes, then removed scripts and left event handlers using document-level selectors that do not inspect `template.content`. A local Chromium red fixture confirmed that a script and an image `onerror` handler inside the captured shadow tree both executed and issued requests when the serialized clone was loaded. Serialization now recursively sanitizes normal and template contents, removing active elements, supported inline event-handler attributes, and `srcdoc`; a regression also verifies that unrelated custom attributes such as `once` remain intact.

The generator also treated captured artifact data as trusted CSS. A synthetic color field injected a second `background-image:url(...)` declaration, and a crafted element index escaped both component and layout selectors; Chromium made a request to the local attacker fixture. Design-token values were interpolated into custom properties and the body rule. The component generator now validates every emitted value, rejects invalid element indexes, and guards token values. For background images it retains gradients and locally captured assets, maps captured URLs to generated-relative asset files, preserves bounded raster data URLs, and removes uncaptured or CSS-escaped resource URLs.

Font reconstruction had two related boundaries: captured font-family names were interpolated into CSS strings and comments, and the font manifest's `file` path was joined to the job directory without confinement. A hostile family produced executable CSS and a sibling font path was copied into the generated output before the fix. Font-manifest and measured-page reads now resolve within the real artifact root, copying rejects symlinks and paths outside that root, family names are CSS-string escaped, descriptor fields are normalized, and comments no longer interpolate artifact text. The general project asset copy performs its own root and real-path check as a second boundary.

| Check | Result |
|---|---|
| Artifact-path red reproduction | Before the fix, traversal and junction paths returned sibling JSON and screenshot references; before asset filtering, both outside-root `localPath` values reached `capturedAssets`. |
| Artifact-loader regression | `node scripts/test-artifact-loader-paths.mjs` passed 10/10: traversal IDs and junction paths cannot expose evidence, only the in-root asset is forwarded, and malformed manifest/page/graph/asset shapes and DOM rows are reported. |
| Shadow-DOM red reproduction | Before the fix, the shadow script and event handler both executed and produced separate fixture requests when the captured document loaded. |
| Shadow-DOM regression | `node scripts/test-shadow-dom-capture-sanitization.mjs` passed 4/4, including retention of a benign `once` custom attribute and zero fixture requests from the clone. |
| Generated CSS and asset-copy regression | `scripts/test-generated-css-artifact-sanitization.mjs` passed 7/7: CSS declaration and selector injection, token/font-manifest injection, outside-root project copies, uncaptured and CSS-escaped URLs are blocked; captured assets map locally; measured colors, gradients, quoted fonts, and project-local assets remain. |
| Phase 0 and security suites | `npm run test:phase0-hardening` passed 104/104. Fresh `npm run test:security-hardening` passed its 73/73 core assertions, replay and platform-artifact browser regressions, standalone UI checks (32/32), artifact-loader checks (10/10), shadow-DOM checks (4/4), and generated-CSS checks (7/7). |
| Reconstruction integration | Fresh `npm run test:reconstruction` passed 14 reconstruction checks, 11 URL-scheme checks, 4 framework-emitter checks, 79 website-understanding checks, and 83 workspace checks. `node scripts/test-responsive-reconstruction.mjs` passed 119/119 across desktop, tablet, and mobile. |
| Font fidelity | `node scripts/test-font-fidelity.mjs` passed 21/21, including the captured font bytes, generated local `@font-face` paths, and substitution evidence. |

These results close the tested page-ID traversal, junction-following, captured-asset and font path, malformed-shape crash, generated CSS injection/egress, and open-shadow-template execution paths. Browser evidence is from Chromium and synthetic local fixtures; it is not a proof of safety for every parser, resource, closed-shadow, or browser path. Artifact authorization, remaining platform sinks, authorized reference-site fidelity, workload capacity, Rust migration, and independent Project A review remain open. Project A is still **not accepted** and production remains **not ready**.

### Malformed capture collection handling — 2026-11-29

A follow-up red fixture wrote valid JSON `null` to a page's `dom.json`. `loadArtifacts()` threw while reading `.missing` from that parsed value, aborting reconstruction instead of reporting malformed evidence. The same unvalidated assumption applied to page artifact objects, graph state collections, and the asset manifest. A missing or non-array `dom.elements` collection was also converted to `[]`, which marked malformed evidence as a genuinely empty page.

The loader now distinguishes read/parse status from parsed artifact data, validates expected object and collection shapes, and supplies safe empty graph collections when graph evidence is malformed. DOM rows must have a nonnegative integer index, a tag, and a rectangle with finite coordinates and nonnegative dimensions; invalid rows are reported and filtered before reconstruction consumes them. `page.elements` and `emptyEvidence` are emitted only when the DOM collection is an array; only a recorded zero-length array is treated as genuine empty evidence.

The artifact-loader regression first failed on the `null` DOM fixture with `Cannot read properties of null (reading 'missing')`. A second red case showed a row with an index and tag but no rectangle passed the loader, despite reconstruction dereferencing `rect.x/y/w/h`. After both fixes, `node scripts/test-artifact-loader-paths.mjs` passed 10/10, covering `null`, array, and scalar shapes, invalid graph collections, invalid DOM rows, and empty-evidence classification. Fresh `npm run test:phase0-hardening` passed 104/104; `npm run test:security-hardening` passed with artifact-loader 10/10, UI pages 32/32, shadow-DOM 4/4, generated-CSS 7/7, and the existing replay and platform-artifact checks. Fresh `npm run test:reconstruction` passed 14/14 reconstruction, 11/11 URL schemes, 4/4 framework emitter, 79/79 website-understanding, and 83/83 workspace checks. Both changed JavaScript files passed `node --check`; `git diff --check` reported no whitespace errors, with line-ending normalization warnings from the existing working tree.

This closes the reproduced malformed-JSON crash and false empty-page classification at the artifact-loader boundary. It does not validate every nested evidence field consumed by every reconstruction subsystem. Reference-site fidelity, broad artifact authorization, workload capacity, Rust migration, and independent review remain open; Project A is **not accepted** and production is **not ready**.

### Active embedded content in serialized captures — 2026-11-29

A Chromium fixture placed an iframe, an object, and an embed inside an open shadow root, plus a delayed `meta http-equiv="refresh"` in the document head. Before the fix, the serialized clone retained each element; loading it made requests to the iframe, object, embed, and refresh fixture endpoints. Script and inline-handler sanitization alone did not block those active browsing and navigation contexts.

The capture serializer now removes frame and plugin elements, portals/fenced frames, and refresh directives while recursively walking ordinary DOM and declarative shadow-template contents. The regression still verifies that benign custom attributes survive. After the change, `node scripts/test-shadow-dom-capture-sanitization.mjs` passed 4/4 with no attacker-controlled requests. Fresh `npm run test:security-hardening` passed its 73/73 core checks, replay and platform-artifact regressions, UI pages 32/32, artifact-loader 10/10, shadow-DOM 4/4, and generated-CSS 7/7. Fresh `npm run test:reconstruction` passed 14/14, 11/11, 4/4, 79/79, and 83/83. `npm run test:phase0-hardening` passed 104/104 on immediate rerun after one earlier 8-second legacy-viewer status timeout; the intermittent timeout did not reproduce and its cause is not established. Changed JavaScript passed syntax checks and focused `git diff --check` found no whitespace errors.

Removing these elements can reduce fidelity for sites whose content is embedded in third-party frames or plugins. This check covers the named Chromium fixture paths only; it does not prove that every external image, stylesheet, navigation, browser channel, or serialized resource is contained. Project A remains **not accepted** and production remains **not ready**.

### Default integration test and output isolation — 2026-11-29

The first `npm test` run passed the vision checks (7/7) but failed the legacy integration assertion `picker injected into preview` (4/5). The assertion expected executable raw HTML with an injected picker, which conflicts with the current server contract: nested artifact URLs return an inert 410 page, and `/preview/:run` redirects to the isolated dashboard viewer. The test now checks those behaviors and uses a unique OS temporary directory for run and video outputs rather than deleting fixed paths under the workspace. The updated `npm test` passed vision 7/7 and integration 6/6.

The first run executed the old test's `rmSync(output/test-edit)` and overwrote `output/_test-video.mp4`; whether either fixed path contained earlier user data cannot be determined from the resulting workspace. The revised test no longer writes to those workspace paths. This is recorded as a test-harness side effect, not evidence about the live preview implementation.

### Legacy asset download memory bound — 2026-11-29

The legacy `cloneUrl()` path downloaded assets through `BrowserContext.request` and checked its 80 MiB limit only after Playwright had buffered the complete response. A separate redirect review did not confirm an SSRF bypass: the installed Playwright `BrowserContextAPIRequestContext` inherits the context proxy, and the configured pinned egress proxy validates each HTTP redirect request before opening its upstream connection. The body-size check was still too late to protect memory from an oversized or chunked source response.

Legacy asset downloads now use the shared guarded transport: every URL and redirect hop is checked with the public-host policy, its resolved addresses are pinned to the socket, and compressed and decoded bodies are capped while streaming. The existing 80 MiB legacy limit is preserved. Browser-context cookies, user agent, and referer continue to reach the asset server, and the v2 `captureAssets()` path now shares the same redirect-validation helper.

`npm run test:asset-capture-ssrf` passed 20/20 local-fixture checks, including denied and allowed redirects, cookie/header forwarding, and early cutoff of a 16 MiB chunked response under a 1 KiB test limit (about 320 KiB reached the local server because of stream buffering). `npm run test:phase0-hardening` passed 104/104; `npm run test:security-hardening` passed its 73 core checks and replay, platform-artifact, UI, artifact-loader, shadow-DOM, and generated-CSS suites; `npm run test:reconstruction` passed 14/11/4/79/83 constituent checks; and `npm test` passed vision 7/7 and integration 6/6. Changed modules passed `node --check`.

This verifies synthetic local HTTP fixtures, not public-origin compatibility or every deployment proxy/TLS configuration. Browser transfer can exceed the configured decoded limit by a bounded amount already buffered by stream layers. Project A acceptance, workload-wide resource budgets, production readiness, Rust migration, and independent review remain open.

### Legacy site-wide asset budget — 2026-11-29

The legacy 80 MiB per-asset limit did not bound total capture volume across a site. Legacy `cloneUrl()` now shares a 256 MiB decoded-body budget across stylesheet capture, media capture, and repair downloads; v2 uses the same constant for its persisted asset budget. The per-asset allowance remains 80 MiB.

The expanded asset fixture passes 21/21. Its 1 KiB aggregate-budget case accepts a 700-byte response, rejects the next 700-byte body despite the 800-byte per-asset allowance, and confirms that no body bytes were sent for the rejected response. This verifies sequential exhaustion. Concurrent in-flight stream buffers can still add bounded transfer overhead; broader live-site and end-to-end disk/workload budgets remain unverified.

### Legacy reconstructed-link origin check — 2026-11-29

The legacy HTML rewriter compared serialized destination URLs to the source origin with `startsWith()`. That allowed a lookalike hostname such as `example.com.attacker.invalid` or a userinfo URL such as `example.com@attacker.invalid` through the filter intended to neutralize external links. It also converted valid `mailto:` and `tel:` links to `#`.

The rewriter now parses the destination and compares its actual origin to the parsed source origin; only HTTP(S) links on that exact origin remain, while mail and telephone schemes are retained and unsupported schemes resolve to `#`. The focused regression first failed on the lookalike/userinfo cases and mail/tel preservation, then passed 4/4. Fresh `npm test` passed vision 7/7 and integration 6/6; changed modules passed `node --check`.

This closes the tested anchor-origin prefix bypass in the legacy HTML helper. Project A acceptance and production readiness remain unmet.

### Legacy reconstructed resource egress — 2026-11-29

A Chromium fixture confirmed that the legacy HTML rewriter could request uncaptured source-host resources from image `src`, `srcset`, video `poster`, inline styles, linked stylesheets, CSS `@import`, CSS `url()`, and `<object data>`. It also reproduced delayed external navigation from retained `meta refresh` and form submission to absolute source URLs through both `form action` and submitter `formaction`. The capture serializer already removes object/frame/plugin elements and refresh directives; the HTML rewrite boundary now independently removes refresh metadata and network-capable object attributes as defense in depth. It removes explicit-scheme form destinations while preserving relative local actions, retains captured resource mappings, removes uncaptured resource attributes and stylesheet links, and filters inline and saved CSS references to captured local assets. CSS-escaped `url()` and `@import` forms are also removed by the tested sanitizer. Small base64 raster data URLs remain available for image `src` and `poster`.

A follow-up Chromium probe reproduced requests from deprecated `<body background>` and `<table background>` attributes. The rewriter now maps captured legacy background attributes locally and removes unmapped ones; small raster data URLs are accepted for these image-valued attributes too.

Further Chromium probes showed that `iframe srcdoc` can execute embedded script, clicking an anchor with `ping` sends a POST beacon independently of its `href`, HTML character references inside inline CSS/SVG values are decoded before CSS URL parsing, and `<link rel=preload as=image imagesrcset>` fetches its own selected candidate. The rewriter now removes `srcdoc`, `ping`, and `attributionsrc`; decodes character references before checking `src`, `href`, `srcset`, `imagesrcset`, resource-link relations, form destinations, inline styles, and SVG presentation CSS; then escapes sanitized values back into HTML. Captured image preload candidates remain local while uncaptured candidates are removed. An `entities` direct dependency provides HTML5 decoding behavior. The Chromium regression covers embedded image/script content, clicked link beacons, entity-encoded navigation/resource schemes, CSS `url()` identifiers and SVG presentation attributes, missing and captured preload candidates, and verifies no source requests.

Follow-up browser probes found that Chromium also fetches quoted URL candidates in `image-set()` and accepts a URL string supplied through `var()`. The CSS rewriter now maps captured `image-set()` string candidates and removes unmapped or dynamic candidates; it covers escaped `image-set` identifiers as well. Uncaptured CSS resources therefore do not rely only on matching literal `url()` syntax.

`node scripts/test-legacy-resource-egress.mjs` passes 5/5 Chromium checks on the current tree: the fixture observes no source-origin resource requests after delayed refresh, form submissions, anchor beacons, and preload selection, while captured local image, stylesheet, legacy background, CSS URL, image-set, and `imagesrcset` assets continue to load. It also checks entity-obfuscated attributes and CSS in inline styles and SVG. Current results: security-hardening passed (73 core assertions, UI 32/32, artifact loader 10/10, shadow DOM 4/4, generated CSS 7/7, link origin 4/4, resource egress 5/5, replay and platform artifact sanitizers); Phase 0 passed 104/104; asset capture passed 21/21; reconstruction passed 14/11/4/79/83; `npm test` passed vision 7/7 and integration 6/6; and full `npm audit` plus `npm audit --omit=dev` each reported zero known vulnerabilities.

This bounds only the tested serialized legacy-resource paths; it is not a proof that all browser egress channels or every HTML/CSS grammar form are contained. Omitting uncaptured media and styles can reduce reconstruction fidelity when capture fails. Project A acceptance and production readiness remain unmet.

### Target authorization attestation at capture entry points — 2026-11-29

Tracing the New Clone UI, `POST /api/tasks`, `POST /api/jobs/explore`, the v1 task runner, and the v2 worker path found that URL safety validation was present but there was no caller attestation that the target was owned or authorized. The UI collected crawl scope, but the API accepted either pipeline without a permission claim. The CLI direct URL path and the two browser execution entry points also lacked a persisted authorization record.

URL capture now requires an explicit target-authorization claim and a recognized scope (`full-site`, `single-page`, or `custom`); custom scope requires explicit `/path` include/exclude clauses. The platform derives and persists the target origin and acknowledgement timestamp, audits the origin and scope instead of copying the full URL into task-create audit metadata, and records the normalized attestation with v1 task metadata and v2 manifests as `targetAttestation` so the artifact credential-key redactor preserves it. Single-page limits are applied by both pipelines; custom v2 route prefixes are filtered before route navigation, while v1 rejects custom scope because its route budget cannot yet enforce those rules. The New Clone UI requires a confirmation checkbox, the CLI requires `--authorized-target`, and both `cloneUrl()` and `runPipelineJob()` validate the origin-bound record immediately before capture. V2 same-origin route discovery now compares parsed origins instead of URL string prefixes. This remains a caller attestation, not independent proof of site ownership.

`node scripts/test-target-authorization.mjs` passed 22/22 checks, including missing/false claims, unsupported scopes and schemes, route-prefix extraction and matching, same-origin lookalikes, origin mismatch, timestamp rejection, loopback-only fixture auto-attestation, refusal to auto-attest a public site or non-HTTP loopback URL, and proof that both browser entry points reject missing authorization before artifact creation. `node scripts/test-platform-ui-shell.mjs` passed all checks, including the no-ack and scope UI gates and the resulting API payload. The Chromium multi-route fixture passed 28/28; under `exclude /about`, the browser visited `/`, `/products`, and `/pricing`, never requested `/about`, and retained the normalized route scope in the manifest. `node scripts/test-endpoints.mjs` passed 27/27 against the authenticated platform and PostgreSQL, covering missing claims, invalid scope, valid v2 custom scope, v1 custom-scope rejection, and the `/api/jobs/explore` gate. That endpoint test uses the memory queue with execution disabled, so the example target was never visited.

The shared API-test helper now adds claims only for loopback targets; it does not silently attest to public websites. G5.5 targets `books.toscrape.com` and `quotes.toscrape.com`, so it now exits before starting platform or browser work unless `CLONER_G55_PUBLIC_TARGETS_AUTHORIZED=1` is explicitly set. The no-flag path was verified to skip. That external journey has not been run in this checkpoint.

This closes the identified missing-acknowledgement path at the platform submission boundary and the v1/v2 browser-runner handoffs. A caller can still make a false claim; target ownership cannot be proven from the submitted URL alone. At this checkpoint, the direct low-level exploration utility remained an internal code API used by fixture and operator scripts; the follow-up below closes that gap. Authorized external-site acceptance is still outstanding. Project A remains **not accepted** and production remains **not ready**.

### Direct exploration and recovery authorization follow-up — 2026-11-29

A call-graph review found that callers could bypass the API and `runPipelineJob()` gates by invoking `runExplorationJob()` directly. The low-level utility now validates the origin-bound attestation as its first operation, before allocating a job ID, creating artifact storage, invoking callbacks, or launching a browser. It applies the `single-page` route cap at this shared boundary and installs a context route that checks every browser navigation against the attested origin and scope before passing it to the shared SSRF guard. This also catches control-triggered navigation that route-discovery filtering alone cannot constrain. The legacy `cloneUrl()` path now uses the same navigation guard and rejects `custom` scope before creating output because v1 cannot enforce custom route prefixes. Local Chromium regressions supplied `maxRoutes=4` with a single-page claim and clicked a button that navigates to `/catalog` through both v1 and v2; v2 recorded `maxRoutes=1`, captured one page, and logged the blocked navigation, while neither pipeline caused the fixture server to receive a secondary-route request. The shared fixture helper creates claims only for HTTP(S) loopback targets; public hosts and non-HTTP schemes are not auto-authorized. The public Tradovate operator script now requires `--authorized-target`, and self-reverse requires an explicit public-target opt-in plus a per-target valid claim. Its ordinary test invocation skips the public-site journey when that opt-in is absent.

Authorization also survives the recovery path. Exported task context carries the normalized manifest attestation; resume plans mark fresh exploration as unrunnable without a valid claim; recovery imports recompute that plan; and the resume handler checks the claim before URL/DNS validation and before calling the guarded low-level utility. A recovery package with no claim can still be inspected or used for non-exploration stages, but it cannot silently revisit its original URL.

Current local validation passed: `scripts/test-target-authorization.mjs` 30/30 (including direct utility rejection before artifact creation, direct single-page route-budget enforcement, v1/v2 control-triggered out-of-scope navigation blocking, rejection of unsupported v1 custom scope, and recovery refusal before URL validation/browser work); `npm run test:exploration` 16 pipeline checks plus 103 fixture assertions; `npm run test:reconstruction` suites 14/14, 11/11, 4/4, 79/79, and 83/83; `npm run test:phase0-hardening` 104/104 plus all platform UI shell checks; and `npm test` vision 7/7 plus integration 6/6. These checks used local fixtures and did not visit public reconstruction targets.

This closes the identified direct-call and recovery-resume authorization gaps. The attestation remains a caller claim rather than independent proof of ownership. G5.5, self-reverse, and live Tradovate acceptance against public sites remain unrun pending explicit authorization; therefore Project A remains **not accepted** and production remains **not ready**.

### Authenticated-session credential egress — 2026-11-29

A two-server loopback reproduction showed that the login helper filled and submitted dummy fixture credentials into a form whose action pointed at a different origin; the collector received the username and password before the fix. The helper now checks the form `action` and every submitter-specific `formaction`, including image submitters, and refuses any off-origin action before filling either field. After that preflight, its context blocks service workers and holds an exact-origin request and egress policy through credential entry, submission, post-submit verification, and session-state capture. The pinned proxy applies that policy before DNS resolution or socket creation on ordinary HTTP, HTTPS CONNECT, and WebSocket Upgrade paths. Chromium also launches with QUIC disabled, a restricted non-proxied WebRTC UDP policy, and non-configurable removal of both WebRTC peer-connection constructors before any target script runs; authentication fails closed if that page check does not hold. The post-submit page is checked against the original attested origin.

The regression suite adds cross-origin form-action and submitter-override cases plus a same-origin form whose scripts attempt cross-origin `fetch`, WebSocket, STUN UDP, and TURN TCP during credential entry and post-submit verification. `npm run test:auth-session` passes 18/18 with zero collector requests, WebSocket upgrades, STUN packets, TURN connections, or TURN bytes and with the expected same-origin login POST. Proxy policy fixtures separately allow the attested origin and reject another origin before resolution on HTTP, CONNECT, and Upgrade. `npm run test:phase0-hardening` passes target authorization 30/30, Phase 0 hardening 116/116, and all platform UI shell checks. After the handoff fix, `npm run test:exploration` also passed its 16 pipeline checks and 103 local fixture assertions.

A separate `keepAlive` probe found that the successful-login handoff removed the credential fence before the exploration pipeline adopted the same context. Its authenticated-page `fetch` reached the second loopback origin. The handoff now retains both the context request route and proxy origin policy until the caller closes the browser. The new test first failed 17/18 on that cross-origin request, then passed 18/18 after the handoff fix; same-origin authenticated requests still work, while cross-origin HTTP and WebSocket probes reach no collector.

This guard deliberately refuses cross-origin identity-provider login flows and can block third-party resources needed by login or authenticated pages, reducing fidelity for sites that depend on external APIs or CDNs. In a temporary auth-context control with WebRTC API suppression removed, the page observed WebRTC APIs but the local STUN/TURN fixtures still saw no traffic through the pinned proxy and Chromium policy; this does not prove general WebRTC containment. The tests use synthetic credentials and loopback servers only. Browser API suppression and Chromium flags are defense in depth, not an OS-level network boundary; they do not establish containment for every possible egress channel, key rollout, historical plaintext cleanup, authorized public-site acceptance, or Project A acceptance. Project A remains **not accepted** and production remains **not ready**.

### Restored-session egress and storage-origin isolation — 2026-11-29

Call-graph review found that authenticated session reuse followed a different browser path from fresh login: it restored the saved cookie and sessionStorage state into an ordinary pooled context with only the navigation-scope route. A local two-origin pipeline reproduction confirmed that target-page JavaScript could POST the synthetic restored session token to a second loopback origin. The new `test:auth-session-reuse-egress` regression failed on that outbound request before the fix.

Restored authenticated sessions now bypass the warm browser pool and use a dedicated Chromium context with service workers blocked, the authenticated WebRTC/QUIC controls, an exact-origin Playwright route, and a pinned egress proxy that rejects other origins before DNS resolution or connection. The fence remains installed until the browser closes. Storage-state localStorage is filtered to the attested target origin before it is injected. A foreign-origin synthetic storage entry demonstrated that the old merge copied it into the target page; after filtering, the same-origin fixture still receives the target session cookie and sessionStorage token but does not see that foreign-origin value. The fixture also verifies that WebRTC constructors are unavailable and that no service-worker script is fetched. Local HTTP and WebSocket collectors receive no session state.

Current focused validation passes: `npm run test:auth-session-reuse-egress` (same-origin cookie/sessionStorage restoration, foreign-origin localStorage exclusion, zero cross-origin HTTP/WebSocket session transfer, and no pooled context); `npm run test:auth-session` 18/18; and `npm run test:phase0-hardening` target authorization 30/30, Phase 0 hardening 116/116, plus all platform UI shell checks. A controlled run with the localStorage origin filter removed failed its new assertion, confirming the regression detects that behavior. All sources and collectors were local loopback fixtures with synthetic state. This does not establish containment for every browser egress channel or replace an OS-level network boundary. Cross-origin identity-provider flows and third-party resources remain intentionally unsupported in authenticated capture; Project A remains **not accepted** and production remains **not ready**.

### WebRTC egress from guarded source-capture contexts — 2026-11-29

A local Chromium fixture navigated through the real `newContext()` capture path and attempted STUN over UDP and TURN over TCP against loopback collectors. Before the context-level control, the source page exposed `RTCPeerConnection`; the collectors recorded 4 STUN packets, 1 TURN TCP connection, and 112 TURN bytes. The pinned HTTP proxy and request routing did not mediate these WebRTC sockets.

Guarded contexts now install an init script before page creation that hides both standard and WebKit-prefixed peer-connection constructors. This covers shared browser-pool and direct capture contexts created through `newContext()`. The local regression then reported `WebRTC disabled`, 0 STUN packets, 0 TURN connections, and 0 TURN bytes. Fresh `npm run test:phase0-hardening` passed target authorization 30/30, Phase 0 116/116, this WebRTC probe, and all platform UI shell checks. Fresh authenticated-session verification passed 18/18; the restored-session egress regression also passed, preserving same-origin cookies and sessionStorage while recording no HTTP or WebSocket transfer to its external loopback collectors.

This is a page-level defense for the demonstrated WebRTC path, not an OS network boundary or proof that every browser egress channel is contained. Ordinary guarded capture contexts still allow service workers. A separate loopback regression confirmed that a controlled service worker's `WindowClient.navigate("/catalog")` is observed by the target-scope route and blocked before the source server receives the request. That check covers the tested navigation path only. No public target was used. Project A remains **not accepted** and production remains **not ready**.

### Caller-supplied credential egress in v1 and v2 — 2026-11-29

The capture call graph showed that `POST /api/tasks`, `POST /api/jobs/explore`, and the CLI can supply cookies or browser storage. V2 only selected its dedicated origin-fenced context for fresh login and saved session state; direct caller-supplied cookies/storage fell through to the pooled or ordinary context. The legacy `cloneUrl()` path likewise restored supplied values into a normally guarded context whose proxy allowed other public destinations. A synthetic two-origin Chromium fixture reproduced a cross-origin HTTP POST containing the supplied cookie and localStorage value through v2. After that path was corrected, extending the fixture to v1 reproduced the same transfer through the legacy path.

Both entry points now classify non-empty caller-supplied cookies, localStorage, or sessionStorage as credentialed capture. They bypass the warm browser pool, launch a dedicated credential browser, block service workers, keep TLS verification enabled, and apply an exact-attested-origin route plus pinned egress policy through context close. The same-origin fixture still receives the supplied values. The regression probes HTTP and WebSocket collectors and confirms they receive no credentials from either path; the v2 manifest reports `credential-isolated`.

`node scripts/test-supplied-credential-egress.mjs` passes both pipeline paths with synthetic credentials and loopback servers only. The test is included in `npm run test:phase0-hardening`. Public-site compatibility, identity-provider and third-party-resource requirements, other browser egress channels, OS-level network confinement, Project A acceptance, and production readiness remain unverified; Project A remains **not accepted** and production remains **not ready**.

The follow-up API-shape check found that the legacy v1 runner parsed cookie arrays, JSON exports, and Netscape `cookies.txt` text, while v2 passed the submitted value directly to Playwright. V2 now parses string exports with the shared cookie parser before allocating artifacts or launching a browser, while preserving caller-provided arrays unchanged. Unsupported non-string/non-array values fail before job artifact creation. The supplied-credential loopback regression passes for a JSON-string cookie export, the legacy array path, and rejected malformed input. API documentation now states the accepted cookie and storage shapes. This verifies parsing and local credential-egress behavior; it does not exercise every browser-cookie extension format or public-site compatibility.

The task-field API check also showed that cookie payload validation enforced only a size cap: an object with the wrong shape could be accepted and then silently yield no applied cookies in the existing v1 parser. Both `POST /api/tasks` and `POST /api/jobs/explore` now validate the cookie type and parseability before queueing; unsupported shapes return HTTP 400. The Phase 0 regression confirms both requests leave the queue unchanged, and the full Phase 0 command passes with 118 checks. This covers the tested malformed-object case; it does not validate every semantic constraint imposed by Playwright on individual cookie records.

A direct Playwright boundary probe extended the finding: arrays with a missing cookie value, a non-string name, or no URL/domain scope passed `parseCookies()` and were rejected later by `BrowserContext.addCookies()`. That delayed failure could start a browser/job and leave partial status or artifacts. Shared cookie normalization now validates names, values, scope conflicts, URL protocol, path, expiration, flags, SameSite, and partition-key types before API queueing, capture artifact creation, or guarded proxy startup. URL-scoped cookie records retain their URL instead of being rewritten into an invalid domain/path combination. Netscape records now normalize through the same validation, preserve the `#HttpOnly_` prefix, and reject malformed non-comment lines rather than silently skipping them.

Verification: `npm run test:phase0-hardening` passed target authorization 30/30, Phase 0 hardening 125/125, guarded-context WebRTC (0 STUN/TURN traffic), v1/v2 supplied-credential egress checks, and all platform UI shell checks. `node scripts/test-supplied-credential-egress.mjs`, `node scripts/test-credential-capture-files.mjs`, and `node scripts/test-credential-files.mjs` also passed; the loopback capture exercises a URL-scoped cookie, while parser assertions cover a Netscape HttpOnly session record and malformed line. These tests use synthetic local credentials. They do not prove acceptance of every browser-extension cookie export or authorized external-site compatibility; Project A remains **not accepted** and production remains **not ready**.

### Recovery import crash consistency and gate revalidation — 2026-11-30

The earlier path-confinement finding and process-crash injection are recorded above in the Project A roadmap. Follow-up implementation adds a same-volume transaction journal published before final artifact promotion, file `fsync` plus atomic rename for journal and shell updates, atomic manifest replacement, and idempotent reconciliation under a PostgreSQL transaction-scoped advisory lock. Authenticated list, get, and resume reconciliation validates the journal and authorizes its owner or current organization membership before changing import state. A lock-coordinated reaper examines at most 32 valid journal-publication `.txn.tmp` files per invocation and rechecks for a transaction or committed shell while holding the matching per-job lock.

On 2026-11-30, `node scripts/test-recovery-shell-paths.mjs` passed 14/14, `node scripts/test-recovery-import-journal.mjs` passed 21/21, and `node scripts/test-recovery-import-crash-consistency.mjs` passed 42/42 against the local development PostgreSQL service. `npm run test:recovery-zip-security` passed 22/22, `npm run test:context-export` passed 74/74, and fresh `npm run test:phase0-hardening` passed target authorization 30/30 and Phase 0 125/125. Fresh `npm run test:phase45` exited 0 and included these recovery suites. `npm run test:production-compose` exited 0 using an isolated seven-service stack with 20 migrations, production Redis/BullMQ recovery paths, restart recovery, renderer limits, and loopback-only API publishing.

The process-crash recovery result assumes shared PostgreSQL and storage volumes with same-filesystem atomic rename. It does not establish power-loss durability or resilience to volume loss/corruption. The reaper handles journal-publication temporary files only; automatic cleanup of unjournaled `.recovery-staging` trees, aggregate quotas across replicas, production workload capacity, authorized reference-site fidelity, and independent review remain open. Both synthetic visual-verification resumes in the context-export test report `completed_with_limitations` and `passed=false`; they are not Project A acceptance evidence. Project A remains **not accepted** and production remains **not ready**.

### Ad-rendering integration harness correction — 2026-11-30

The ad-rendering test expected generated HTML from the platform’s raw `/preview/:id/index.html` route, which now returns 410 to prevent direct execution of imported artifacts. The harness now reads generated artifacts from a test-only loopback deployment origin and uses a local fixture as the provider-loader simulator. It separately verifies that the platform raw preview still returns 410 without executable clone markup. The browser requests are restricted to the clone-test and local fixture origins. The corrected test passes 46/46, including v1/v2 ad behavior, opt-in toggles, owner authorization, visible placement, and layout checks. This test does not exercise the external provider over the public network; the provider-network smoke was skipped because no owner-zone environment was configured.

The first failed run exposed a harness setup defect: a statically imported test helper loaded its task store before the test changed into the throwaway sandbox. The initial run failed at 32/45 and left one synthetic task directory at `platform-data/tmx27bwp1dqt2`. The helper is now dynamically imported after the sandbox change, and the corrected rerun keeps new artifacts inside the test sandbox. Removal of the earlier directory was rejected by the automatic approval review, so it remains untouched. Its contents were not inspected or modified.

## Read-only revalidation — 2026-11-30

This pass inspected the current working tree. At the start, `HEAD` was `6b13646` on `codex/task-deletion-ledger`, with extensive pre-existing staged, unstaged, and untracked work. No reset or cleanup was performed; results below describe the checkout as inspected, not the committed `HEAD` alone.

| Check | Result | Scope and limit |
|---|---|---|
| JavaScript syntax | `node --check` over 430 `.js`/`.mjs` files under `src/`, `scripts/`, and `bin/`: 0 failures. | Parse check only; it does not execute modules or verify runtime behavior. |
| Reconstruction acceptance | `node scripts/test-verification-acceptance.mjs`: 43 passed, 0 failed. | Synthetic evidence exercises required-stage, interaction, behavior, visual-coverage, and report-persistence gates; it is not a browser reconstruction run. |
| Artifact loader boundary | `node scripts/test-artifact-loader-paths.mjs`: 10/10 passed. | Synthetic traversal, symlink, malformed-evidence, and path-containment cases use and remove a dedicated OS temporary directory. |
| Installed top-level dependencies | `npm ls --depth=0 --offline`: exit 0; all nine declared root dependencies resolved. | Inventory only; no advisory database or vulnerability audit was consulted. |

The package manifest has no general build, lint, or type-check script. These checks do not establish a clean install, full-suite health, production workload capacity, authorized reference-site fidelity, or production acceptance. Project A remains **not accepted** and production remains **not ready**.
