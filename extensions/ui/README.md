# CodeMCP for VS Code — UI companion

Runs on your local machine: owns the managed CodeMCP gateway process, shows connection status in the Activity Bar and status bar, and talks to the workspace companion.

Install the **CodeMCP** extension pack (`mewisme.codemcp-ui`): it installs both companions, locally or on the remote host as appropriate.
No Rust toolchain is needed; the native pieces ship inside the platform-specific package.

The workspace is trusted-gated: in an untrusted workspace the companions only report status.
This extension does not sandbox processes; see the repository documentation for the security model.
