# Universal AI Context Intelligence & Execution Engine

**Date:** 2026-11-26

## Product boundary

UACIE is a new, local-first Rust application in `uacie/`, alongside the existing
JavaScript Cloner. It does not rewrite the Cloner, share its databases, or
silently read its credentials. This preserves the working product while giving
UACIE a separately buildable and testable boundary. Integration with Cloner
recovery exports is a later adapter using the existing versioned package
contract.

The first release is a working local application, not an ingestion-only
library: users can import conversations, inspect evidence-backed reconstructed
state, search original messages, resume from a checkpoint, chat through an
explicitly selected provider, and run bounded development tasks through a
recorded verification state machine.

## Architecture

Use one Rust binary and library crate with modules for `domain`, `ingestion`,
`storage`, `reconstruction`, `memory`, `retrieval`, `prompt`, `providers`,
`chat`, `execution`, `verification`, `security`, `monitoring`, and `interface`.
The library owns contracts and business rules; the CLI and local web interface
are thin clients of those contracts. Start with SQLite, transactions, and
FTS5 rather than a service fleet or a required remote vector database.

The ingestion path is:

`explicit local input → source hash/provenance → platform adapter → canonical records → transactional store → indexed retrieval`

The resume path is:

`selected source checkpoint → exact source records + execution evidence → validated context packet → user-visible preview → provider request or local export`

Conversation messages, derived summaries, reconstructed claims, and execution
records remain separate records. A model-generated statement is never promoted
to verified execution evidence. Each derived claim and summary retains source
message IDs, confidence, and verification status. Imports are idempotent by
source fingerprint and stable source identity.

## Persistence and memory

SQLite stores projects, sources, conversations, ordered messages, tool events,
attachments, checkpoints, decisions, constraints, memory chunks, execution
events, verification runs, provider metadata, and branch relationships.
Original import files are copied into a content-addressed local source area;
normalized content references them by hash and JSON pointer/message ID.
SQLite FTS5 supplies local full-text retrieval. The retrieval interface leaves
room for optional embeddings later, but does not claim semantic search until an
embedding model is configured and its index is present.

Memory layers are explicit: raw imported records; the active conversation;
working state; episodic event history; reusable/project memory; and execution
evidence. Compaction creates new versioned summary chunks and never deletes
source records. Validation checks that source references resolve and that
decisions, constraints, open issues, and execution evidence retain their
provenance before the active context points at a new chunk.

## Sources and adapters

Adapters accept user-supplied files only. The initial formats are Markdown,
plain text, JSON/JSONL, ChatGPT account-export ZIP/JSON, Claude account-export
JSON, and Codex CLI history/session JSONL. Add format detection with an
explicit override, preserve unknown fields as source metadata, and return a
clear unsupported-format error rather than guessing or scraping private UI
endpoints. The OpenAI account export is a ZIP containing JSON conversation
data, with numbered conversation JSON files possible for larger exports.
Claude users request their own export through Settings → Privacy. Codex CLI
history persistence is configurable and writes local `history.jsonl`; richer
session continuation remains delegated to supported Codex CLI commands rather
than undocumented internal APIs.

PDF, document, repository, Git history, and user-provided public URLs are
separate adapters. URL ingestion must validate scheme, DNS/IP targets, redirect
targets, response size, and content type; private, loopback, link-local, and
metadata-service destinations are rejected. It runs only for a URL the user
explicitly submits.

## Provider and prompt contracts

Expose a common asynchronous text-generation interface with provider ID,
model ID, message content, requested capabilities, timeout, and cancellation.
Implement OpenAI-compatible Chat Completions and Anthropic Messages first;
local servers that implement the compatible contract use a configured base
URL. Capabilities are declared/configured and checked before a feature is
selected. A connectivity probe is an explicit user action.

API keys come from process environment or an OS credential store; the database
and logs contain only provider metadata and key-presence status. Before a
provider call, show the exact context packet, provider/model, and whether local
files or imported history are included. No imported content is transmitted
until the user confirms that request. Fast/Balanced/Deep/Maximum modes map to
supported provider parameters and local retrieval/verification budgets; the UI
reports unsupported controls instead of implying they were honored.

Prompt intelligence has a deterministic analysis stage and an optional
model-assisted enhancement stage. It preserves the original prompt, records
additions and assumptions separately, and lets the user inspect and edit the
final prompt before sending it. Clear, complete specifications pass through
without gratuitous expansion.

## Execution and verification

Task execution is opt-in and bounded. Every task has a persisted state,
acceptance criteria, command allowlist, timeout, retry count, cancellation
state, changed-file list, and append-only evidence. Commands require explicit
user approval; tests/builds run as separate recorded operations. A task can be
`VERIFIED` only when its declared checks have actual successful result records.
Model claims alone cannot set that state. Failures stop after bounded retries
and remain visible with logs and recovery checkpoints.

## Interface and operations

Provide a local-only web interface with a conversation/project sidebar, chat,
provider and reasoning selection, prompt/context previews, memory inspector,
task status, and verification evidence. The HTTP service binds to loopback by
default. No external account integration is implied by the interface.

Record bounded application diagnostics, database health, task timings, and
process resource samples where supported. Do not claim GPU or temperature
measurements unless a platform-specific sampler actually returns them.
Backups include a SQLite snapshot and source-file manifest; restore validates
schema version, hashes, and foreign-key integrity before use.

## Delivery sequence

1. **Local continuity slice:** Rust crate, SQLite schema, import adapters,
   provenance, reconstruction, FTS retrieval, checkpointed resume, CLI.
2. **Interactive intelligence:** local web chat, provider adapters, consent
   preview, capability-aware reasoning modes, prompt inspection.
3. **Reliable memory and execution:** loss-aware compaction, memory inspector,
   approved bounded execution, verification evidence and recovery.
4. **Source and operational breadth:** PDF/document/URL/Git adapters,
   embeddings as an optional capability, export/backup, resource monitoring,
   Cloner recovery-package interoperability.

Each delivery remains runnable and covered by offline fixtures. Provider
integration tests use a local mock HTTP server; real provider requests are
never part of the default test or build commands.

## Acceptance boundary

The product is not complete until it has a working import → inspect → search →
resume → chat → task execution → build/test evidence workflow, durable state
across restart, and a usable local interface. Acceptance must distinguish
implemented code from real-provider-tested behavior. An unavailable export,
provider, or platform feature is reported as unverified or unsupported rather
than simulated.
