# Capabilities

**Language:** English · [Tiếng Việt](../vi/guides/capabilities.md).

Capabilities are what you add to CodeMCP with files: upstream MCP servers, and rules, prompts, agents, tools, workflows,
profiles, bundles and skills. The **Capabilities** page of the Control Center shows what was found, where it came from and
why something is not in use. Adding a definition never grants a permission: every call still goes through the permission
mode and approvals.

## Where definitions live

| Scope | Directory | Meant for |
| --- | --- | --- |
| Global | `~/.cm/` (or `CODEMCP_CONFIG_DIR`) | you, in every workspace |
| Project | `<root>/.agents/` | the team, committed |
| Project-local | `<root>/.cm/` | you, in this project; **Exclude .cm from Git** keeps it out of commits |

A higher scope (project-local over project over global) replaces a definition of the same name as a whole. Each directory
may hold `mcp.json`, `capabilities.json` (settings), `capabilities.lock.json`, and `rules/`, `prompts/`, `agents/`,
`tools/`, `workflows/`, `profiles/`, `bundles/`, `skills/`. Unknown fields and duplicate JSON keys are errors, listed on the
**Diagnostics** tab. Project files are read only in a trusted VS Code workspace for anything that runs.

## Upstream MCP servers

```json
{"schemaVersion": 1, "servers": {
  "docs": {"transport": "stdio", "command": "npx", "args": ["-y", "docs-mcp@1.0.0"]},
  "remote": {"transport": "streamableHttp", "url": "https://example.com/mcp", "auth": {"type": "oauth", "credentialRef": "work"}}
}}
```

CodeMCP speaks MCP `2026-07-28` only; an older server is reported as incompatible. `auth` is `none`, `bearer`, `header`,
`env` or `oauth`. A file holds a reference (`credentialRef`), never a secret.

1. **Add** or **Import** a server, or find one with **Search registry**. Adding and editing a server happen in a
   [form editor tab](editor-ui.md#form-editor-tabs); **Review change** shows the file diff before anything is written, and saving
   never trusts, connects or runs a server.
2. **Review and trust** it: the exact command or URL and the definition digest are shown. Any change needs trust again.
3. Give it its credential (**Set credential**) or **Authorize** it. For OAuth the browser opens the issuer's page; after you
   approve, copy the address the browser was sent back to (the page itself does not load) and paste it into the editor.
   **Sign out** revokes the authorization where the server supports it and removes the tokens.
4. **Connect**. Its tools appear to MCP clients as `mcp__<server>_<tool>` and ask for approval unless you run in Full Control.

A connected server that can no longer be reached, or whose change notifications stopped, is shown as degraded with the
reason. CodeMCP keeps trying, also at a new address of the server, and shows it as ready again when it answers. A call that
failed is never repeated. An expired sign-in is renewed by itself; you are asked to authorize again only when it cannot be.

Secrets and tokens are kept in the editor's secret storage, bound to the server they were given for, and sent only to your
own gateway, which holds them in memory. The server details show prompts, resources, the lockfile entry and an identifier
to copy.

## Files other than servers

| Kind | File | What it does |
| --- | --- | --- |
| Rule | `rules/<name>.md` | added to the project instructions that `project_context` returns, labelled with where it came from |
| Prompt | `prompts/<name>.md` | an MCP prompt with `{{argument}}` substitution |
| Agent | `agents/<name>.json` | `subagent_start` with `agent: "<name>"`: its prompt goes before the task; its scopes and profile only narrow the run ([Subagent](subagent.md)) |
| Tool | `tools/<name>.json` | `custom__<name>`: one governed call of an existing tool |
| Workflow | `workflows/<name>.json` | `workflow__<name>`: a few governed calls in order |
| Profile | `profiles/<name>.json` | narrows the tools, skills, prompts and rules in use; it never adds or permits anything |
| Bundle | `bundles/<name>.json` | definition files and servers to preview and write into a scope |

Tools and workflows from a project run only after you trust them. Choose the active profile with **Select profile**, or name
a `defaultProfile` under `settings` in `capabilities.json`. A choice is remembered per workspace; when a project changes what
the chosen name stands for, [only the fixed tools are kept](../reference/capability-config.md#profiles) until you choose again. An `include` list without
`execute` also stops code runs, and a `capabilities.json` that cannot be read leaves only the fixed tools (`search`, `execute`, `wait` and `workspace_info`). Rule texts are data from files: they cannot change tool policy
or permissions. Skills follow [Skills, context and memory](memory-and-skills.md); `.cm/skills` and `~/.cm/skills` are read too.

## Finding tools, and turning Capabilities off

**Tools & resources** filters by search, origin and visibility and is shown in pages; a tool hidden by a profile links to that
profile. The **Overview** list of items that need attention is paged too.

With `codemcp.capabilities.enabled` off, CodeMCP offers only its built-in tools, and saved servers and definitions are not
listed or loaded; the page has **Open setting**. You can still **Add**, **Import** and edit: that writes the files only.
Nothing starts until you turn the setting on, and files, trust and credentials are kept. If the setting, the lock or a
server's trust changes while you review a server change, check the effect and confirm again.

## When something does not work

The **Diagnostics** tab lists file errors, lockfile mismatches and credential problems; **Call history** opens the recorded
calls with their results. A server that does not connect shows its state and reason in its details.
