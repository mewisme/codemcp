# CodeMCP for Visual Studio Code

Gives MCP clients controlled access to the workspace open in VS Code: editor-native read, search, edit and command tools, with
your approval for anything that changes state.

- **Editor:** Microsoft Visual Studio Code 1.147 or newer (Stable or Insiders). Other editors derived from VS Code are not supported.
- **One extension** (`mewisme.codemcp`). It runs in the host that owns your project (local, WSL, SSH or Dev Container) and starts the
  managed Rust gateway there. No Rust toolchain is needed; the native pieces ship inside the platform-specific package.
- **Where to look:** Activity Bar → CodeMCP (Workspace, Chat Tasks, Providers), the Control Center tab and the status bar item.
- **Trust:** in an untrusted workspace the extension only reports status. Virtual workspaces are not supported.
- **Network:** nothing listens or connects until you enable the local HTTP endpoint or a tunnel.
- **Security:** approvals and Workspace Trust are policy, not an OS sandbox.

Documentation, configuration reference and security model: see the repository README and the `docs/` folder.
