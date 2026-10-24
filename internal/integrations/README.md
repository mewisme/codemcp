# Integrations scope

Reserved for first-party optional CodeMCP integrations. It is not a generic plugin platform.

New optional first-party capability implementations belong below this root.

Ponytail and Caveman are owned here together with the canonical integration identity, status, and configuration contracts. Ponytail v5 guidance is embedded in Go: its configured default is global, its transient mode is scoped to a trusted controller and workspace, and review/audit/debt/gain/help are one-shot instructions. It can request reuse information from the existing CodeGraph tool when indexed, without a second code index or an upstream Node hook runtime. The Claude Code band/board and transcript importer are not implemented by CodeMCP. Additional first-party integrations extend this domain without creating a generic plugin authority.

Integrations must not depend on presentation adapters.

The browser integration detects user-installed Chrome, Chromium, or Edge executables and owns only CodeMCP-isolated browser profile state. It does not download, install, update, or mutate browser binaries, and it never targets a user's ordinary browser profile.
