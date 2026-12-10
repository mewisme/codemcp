# Security policy

## Supported versions

Security fixes are made on the latest release and on the `vscode` branch. Older versions are not patched.

## Reporting a vulnerability

Do not open a public issue for a suspected vulnerability. Report it privately through
[GitHub private vulnerability reporting](https://github.com/mewisme/codemcp/security/advisories/new).

Include:

- the CodeMCP version (Control Center, About page), VS Code version and operating system;
- what you did, what you expected and what happened;
- the smallest reproduction you can give, using placeholders instead of real tokens, hostnames or paths.

Never attach credentials, tunnel tokens, logs or files from real projects.

You can expect an acknowledgement within a few days and a status update once the report is triaged. Fixes are released with a
[CHANGELOG](CHANGELOG.md) entry, and reporters are credited if they wish.

## Scope

In scope: the gateway, the extension, the approval and OAuth consent flow, workspace fencing, path and credential-file guards,
tunnel handling and the packaged VSIX.

The threat model, what CodeMCP does and does not claim (it is not an OS sandbox) and the known advisories are in
[docs/concepts/security.md](docs/concepts/security.md).
