# Integrations scope

Reserved for first-party optional CodeMCP integrations. It is not a generic plugin platform.

New optional first-party capability implementations belong below this root.

Ponytail and Caveman are owned here together with the canonical integration identity, status, and configuration contracts. Ponytail v5 guidance is embedded in Go: its configured default is global, its transient mode is scoped to a trusted controller and workspace, and review/audit/debt/gain/help are one-shot instructions. It can request reuse information from the existing CodeGraph tool when indexed, without a second code index or an upstream Node hook runtime. The Claude Code band/board and transcript importer are not implemented by CodeMCP.

Caveman v4 voice guidance is likewise embedded in Go. Its persisted config remains `integrations.caveman.active` and `integrations.caveman.mode`; legacy intensity names remain accepted while current caveman/ultracave/megacave content is available. Mode state belongs to the trusted controller and workspace; commit/review/help guidance is one-shot and must not mutate mode or perform operations without the existing tool authorizations. Caveman integration is local-only: it does not install or activate the upstream Caveman proxy/Engine, Caveman Cloud routing, outbound telemetry, remotely hosted model selector, Blocks executable runtime, or upstream file-compression scripts. Native optional ReadLess and reusable output-analysis helpers operate only on locally accessible data and preserve the canonical original source for authorized re-reading. They cannot silently intercept requests, replace MCP tool results, rewrite prompts, replay provider traffic or infer verified token savings.

Caveman's native optional tools are `caveman_local_read` and `caveman_local_suggest`. `caveman_local_read` reads only an explicitly selected registered-workspace file through CodeMCP's rooted filesystem controls, refuses symlink and common secret-file paths, and returns a bounded preview with the original path, SHA-256, completeness marker and instructions to recover the full unchanged original via `read_text_file`. Its summarizer is Go-only and accepts up to 1 MiB input with a 1–64 KiB result budget. `caveman_local_suggest` consults static safe command templates to suggest existing CodeMCP read-only tools; it never executes the command, shells out, or installs scripts. Raw suggestion commands are not retained in Caveman tool-call observability. Local-only refers to processing and storage: these tools do not redact file contents; an authorized file can still contain credentials, and returned MCP preview text can become part of the current model conversation. Never treat filename-based exclusions as secret scanning. Both tools are opt-in and independent of transient voice mode.

Additional first-party integrations extend this domain without creating a generic plugin authority.

Integrations must not depend on presentation adapters.

The browser integration detects user-installed Chrome, Chromium, or Edge executables and owns only CodeMCP-isolated browser profile state. It does not download, install, update, or mutate browser binaries, and it never targets a user's ordinary browser profile.
