# Credential Key Rotation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use the existing native Codex session to implement this plan task-by-task. Keep every change in the current worktree and preserve unrelated user files.

**Goal:** Allow the API and workers to rotate the active credential-encryption key without making pending BullMQ jobs or task-owned encrypted credential files unreadable.

**Architecture:** Keep `CLONER_CREDENTIAL_ENCRYPTION_KEY` as the write key and add an optional bounded comma-separated list of previous keys for authenticated decryption only. AES-GCM remains unchanged; the active key is tried first, then up to four previous keys. Task-owned private files can be rewrapped under the active key when read, while imported artifact files remain untouched.

**Tech Stack:** Node.js `crypto` AES-256-GCM, environment schema validation, BullMQ producer/worker boundary, encrypted JSON files, Compose and Kubernetes secret templates.

**Spec:** `docs/phase-0-forensic-audit.md`, `docs/project-a-remediation-roadmap.md`, and the user-provided master directive at `C:\Users\Unkno\.codex\attachments\c4c2a5e1-09ab-46ba-9e68-1e6b6cd4f512\Pasted text.txt`.

## Global Constraints

- `CLONER_CREDENTIAL_ENCRYPTION_KEY` remains the active 32-byte key used for every new envelope.
- `CLONER_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS` is optional, comma-separated, and limited to four valid 32-byte base64 or 64-character hexadecimal keys.
- Credential envelopes retain AES-256-GCM, fresh 96-bit IVs, authenticated context, and generic failure messages that never expose credential or key values.
- Plaintext queue jobs remain rejected; credential-bearing writes remain fail-closed when the active key is absent or invalid.
- Only platform-owned task-private files may be automatically rewrapped. Explicitly imported source files are not modified.
- Do not rotate, delete, or rewrite live user data, queues, deployment secrets, or existing runtime artifacts during this code change.

## Review Focus

- Invalid, duplicated, empty, or over-limit previous-key lists must fail configuration without echoing key values.
- A valid envelope encrypted with an old key must authenticate only when that key is configured as previous and the job/file context matches.
- New queue and file writes must use the active key even while old keys remain configured.
- A credential file read with rewrap enabled must be rewritten under the active key; a normal imported-file read must leave its source bytes unchanged.
- Workers must reject malformed/tampered envelopes and must not execute clone work when no configured key authenticates the payload.

## File Structure

- `src/security/credential-envelope.js`: previous-key parsing, active-first authenticated decryption, and successful-key metadata.
- `src/security/credential-file.js`: optional controlled rewrap for files that decrypted with a previous key.
- `src/platform/tasks.js`: its existing private-task load path rewrites files through the active key after decrypting; keep this behavior scoped to the owned task directory.
- `src/config-schema.js`: validate and redact the optional previous-key setting.
- `.env.example`, `docker-compose.prod.yml`, `k8s/20-secrets.yaml.example`: expose the optional previous-key setting to both API and worker processes.
- `scripts/test-credential-envelope.mjs`, `scripts/test-credential-files.mjs`, `scripts/test-k8s-manifests.mjs`: pin crypto, file ownership, configuration, and deployment behavior.
- `docs/phase-0-forensic-audit.md`, `docs/project-a-remediation-roadmap.md`: record the supported rotation procedure and verification limits.

---

### Task 1: Add bounded previous-key decryption

**Files:**
- Modify: `src/security/credential-envelope.js`
- Modify: `src/config-schema.js`
- Test: `scripts/test-credential-envelope.mjs`

**Interfaces:**
- `sealCredentialPayload(payload, { key, context, scope })` continues to encrypt with one active key.
- `openCredentialPayload(payload, { key, previousKeys, context, scope })` tries the active key first, then each configured previous key.
- `openCredentialPayloadWithMetadata(payload, options)` returns `{ payload, keyIndex }`, where index `0` means active key and positive indices identify the matching previous-key slot.
- `isValidCredentialEncryptionKeyList(value)` accepts an empty optional value or at most four unique valid key encodings.

- [ ] Add tests for old-key decryption with an active-plus-previous ring, active-only rejection of old ciphertext, malformed/duplicate/over-limit rings, context binding, and secret-safe configuration errors.
- [ ] Run `node scripts/test-credential-envelope.mjs` and confirm the new rotation checks fail before implementation.
- [ ] Implement strict key-list parsing and generic active-first AES-GCM decryption; preserve the current envelope shape and job-bound AAD.
- [ ] Run `node scripts/test-credential-envelope.mjs` and confirm queue-worker processing accepts a pending old-key job while new jobs still use the active key.

### Task 2: Rewrap only platform-owned private files

**Files:**
- Modify: `src/security/credential-file.js`
- Test: `scripts/test-credential-files.mjs`

**Interfaces:**
- `readCredentialJson(file, { purpose, allowPlaintext, key, previousKeys })` decrypts with the configured ring and never rewrites its input.
- `loadPrivateCredentials(taskId)` already rewrites task-owned private files after reading; with previous-key support this becomes the controlled rewrap path.

- [ ] Add a temporary-directory test that reads an imported old-key file with the new active key plus old previous key and verifies the read leaves its source bytes unchanged.
- [ ] Add a platform task test that writes an old-key private file, loads it through `loadPrivateCredentials()`, then proves the rewritten file opens with the active key alone.
- [ ] Run `node scripts/test-credential-files.mjs` and confirm the rotation test fails before implementation.
- [ ] Keep `readCredentialJson()` read-only; rely on `loadPrivateCredentials()`'s existing atomic write to rewrap only task-owned files, and leave plaintext import behavior and externally supplied files unchanged.
- [ ] Run `node scripts/test-credential-files.mjs` and confirm all encryption, containment, migration, and rotation checks pass.

### Task 3: Wire production configuration and close verification

**Files:**
- Modify: `.env.example`
- Modify: `docker-compose.prod.yml`
- Modify: `k8s/20-secrets.yaml.example`
- Modify: `scripts/test-k8s-manifests.mjs`
- Modify: `docs/phase-0-forensic-audit.md`
- Modify: `docs/project-a-remediation-roadmap.md`

- [ ] Add the optional secret variable to API and worker deployment environments and the Kubernetes secret template; keep it optional and empty by default.
- [ ] Extend the Kubernetes contract test to ensure the new secret is included and marked secret by schema.
- [ ] Run `npm run test:credential-envelope`, `npm run test:credential-files`, `npm run test:k8s`, and syntax/diff checks.
- [ ] Document rotation: generate a new active key, put the prior active key in the previous-key list on API and workers, retain it until pending-job retention and encrypted artifact retention have elapsed, then remove it. Do not remove a key needed by queued jobs or unread retained files.
- [ ] Record that the tests use local synthetic data; live Redis, production secret rollout, and Windows ACL behavior remain unverified.
