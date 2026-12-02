# UACIE

UACIE is a local Rust application for importing conversation exports, keeping
their original files, searching message text, and continuing in a separately
stored chat session.

Run the local interface:

```powershell
cargo run -- serve
```

The server binds to `127.0.0.1:4783`; non-loopback bind addresses are rejected.
Set `UACIE_DATA_DIR` or pass `--data-dir <directory>` before the subcommand to
choose the local SQLite database and content-addressed source directory.

The interface imports user-selected ChatGPT, Claude, Codex, Markdown, text,
JSON, JSONL, and supported ZIP exports. It recognizes Cloner recovery ZIPs with
`context.json`, checks the canonical context digest and every referenced file
hash, and retains the original ZIP. Import never contacts a provider.

Search uses SQLite FTS5 exact-text matching. Resume context stays within the
selected source conversation, ChatGPT export branch when available, and selected
message checkpoint. The request preview displays the provider destination and
the full message list. The provider call proceeds only after the user approves
that preview; redirects are disabled so request content cannot be forwarded to
an unreviewed destination. API keys are read from process environment at send
time and are never written to the database or returned by the status endpoint.

The built-in prompt review is deterministic local text analysis. Fast,
Balanced, Deep, and Maximum control retrieval and output-token budgets; they do
not claim to activate undocumented provider reasoning controls.

## Current boundary

Implemented: local import and provenance, SQLite/FTS storage, bounded
conversation context, basic sensitive-string redaction, prompt suggestions,
explicit provider preview, OpenAI Chat Completions and Anthropic Messages
adapters, OpenAI-compatible local/custom endpoints, and persisted chat sessions.

Still required for the full UACIE vision: validated loss-aware memory
compaction, semantic/vector retrieval, PDF and repository/Git ingestion, richer
source-specific tool/artifact reconstruction, task execution and approval
state machine, recorded build/test evidence, backup/restore, resource
monitoring, streaming/cancellation, OS credential-store integration, and
provider capability discovery. A stored conversation or assistant reply is
not treated as proof that a command ran or a test passed.

Provider contract tests use loopback mock servers. No live provider request is
part of the test suite.
