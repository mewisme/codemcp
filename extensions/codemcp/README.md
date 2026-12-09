# CodeMCP for Visual Studio Code

An extension for **Microsoft Visual Studio Code 1.147 or newer** (Stable and Insiders; other editors derived from VS Code are not
supported). One extension (`mewisme.codemcp`). It runs in the host that owns your project (your machine, or a WSL, SSH or Dev
Container host), starts the managed Rust gateway there, shows status in the Activity Bar (Workspace, Chat Agents, Providers), the
Control Center tab and the status bar, and provides the editor-native tools. No Rust toolchain is needed; the native pieces ship inside the platform-specific package.

The workspace is trusted-gated: in an untrusted workspace the extension only reports status.
This extension does not sandbox processes; see the repository documentation for the security model.
