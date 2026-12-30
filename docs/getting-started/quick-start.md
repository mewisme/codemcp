# Quick start

**Language:** English · [Tiếng Việt](../vi/getting-started/quick-start.md).

This page takes a fresh install to a connected MCP client. Prefer to watch? The [Getting Started tutorial](https://youtu.be/dvyUQpAX8Hc) (8:40) walks through the same path and builds a feature.

## Before you begin

- Microsoft Visual Studio Code 1.82.0 or newer (Stable).
- Install from [VS Marketplace](https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp) or [Open VSX](https://open-vsx.org/extension/mewisme/codemcp). Alternatively, build a `codemcp-<version>-<platform>.vsix` with
  [building and testing](../development/building-and-testing.md) and [releasing](../development/releasing.md), or take the
  artifact from CI. Standalone VSIX packages are not code-signed.
- For a remote window (WSL, SSH, Dev Container) the package for the **remote** platform must be installed on the remote host.

## Install and activate

1. Install from a marketplace above, or install a VSIX and reload the window:

   ```sh
   code --install-extension codemcp-<version>-<platform>.vsix
   ```

   Verify the file against `SHA256SUMS.txt` first when you have it. CodeMCP is one extension; nothing else is required.
2. Open a folder and **trust the workspace**. In an untrusted workspace the extension only reports status.
3. In the Activity Bar open **CodeMCP** and run **Activate Here**. Only one workspace per machine is active at a time; activating
   another window hands the workspace over ([coordination](../concepts/coordination.md)).
4. Open the **Control Center** (the button in the sidebar, or the status bar item). On **Overview** the gateway should
   be `Ready` and the permission mode `Ask for Approval`.

## Connect a client

Nothing listens until you turn a transport on. For a client on the same machine:

1. Control Center → **Connections → Local MCP**: turn on **Local MCP HTTP** (setting `codemcp.localHttp.enabled`, machine scope,
   default `false`). Turning it on creates a fresh bearer token; turning it off revokes the token and its sessions.
2. Choose **Copy connection** and paste the result into the client. It is Streamable HTTP at `http://127.0.0.1:<port>/mcp` with
   an `Authorization: Bearer <token>` header.
3. Ask the client to read a file. Reads run without a prompt. A write, command, network or control call opens an approval in the
   editor that shows exactly what will run.

For remote or hosted clients see [Connections](../connections/overview.md).

## What to read next

- [Permissions and operations](../guides/permissions-and-operations.md): what each permission mode lets through.
- [Editor UI](../guides/editor-ui.md): where everything is in the sidebar and Control Center.
- [Security](../concepts/security.md): what approvals do and do not protect.
- [Troubleshooting](../troubleshooting.md).
