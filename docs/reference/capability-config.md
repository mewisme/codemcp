# Capability definition files

CodeMCP reads capability definitions from plain JSON files. Reading them starts nothing: every
upstream server stays inert until you trust its exact definition.

## Where the files are

| Scope | Directory | Precedence |
| --- | --- | --- |
| Global | `~/.cm` (or `CODEMCP_CONFIG_DIR`) | lowest |
| Project, shared | `<root>/.agents` | |
| Project, private | `<root>/.cm` | |
| Session overlay | in memory, per window | highest; can only switch servers off |

Each directory may hold `mcp.json`, `capabilities.json`, `capabilities.lock.json` and the
[definition directories](#definition-directories). CodeMCP does not read other files of those
directories as configuration, such as another product's `config.json`.

`mcp.json`, `capabilities.json` and `capabilities.lock.json` are at most 256 KiB, nests at most 32 levels and needs `"schemaVersion": 1`. Unknown
fields and duplicate keys are errors.

## JSON Schemas

[`schemas/`](schemas) holds a JSON Schema (draft 2020-12) for editors and tools:
`mcp.schema.json`, `capabilities.schema.json`, `capabilities.lock.schema.json`, one per JSON
definition kind (`agent`, `tool`, `workflow`, `profile`, `bundle`, `plugin`), and `rule` and
`prompt` for the front matter of the Markdown kinds. CodeMCP's parser is stricter than the schemas:
it also rejects duplicate keys, secrets, oversized files, cycles in workflows and names that point
nowhere.

## `mcp.json`

<!-- example: mcp -->
```json
{
  "schemaVersion": 1,
  "disabledServers": ["unused"],
  "servers": {
    "shadcn": {
      "transport": "stdio",
      "command": "npx",
      "args": ["shadcn@4.0.0", "mcp"],
      "env": { "LOG_LEVEL": "warn" },
      "cwd": ".",
      "toolCategories": { "list_items": "read" }
    },
    "remote": {
      "transport": "streamableHttp",
      "url": "https://example.com/mcp",
      "auth": { "type": "oauth", "credentialRef": "work", "scopes": ["read"] }
    }
  }
}
```

A server id is 1 to 32 characters of `a-z`, `0-9` and `-`, not starting with `-`. A file holds at
most 256 servers.

| Field | Applies to | Meaning |
| --- | --- | --- |
| `transport` | required | `stdio` or `streamableHttp` |
| `command`, `args`, `env`, `cwd` | stdio | at most 64 arguments of 4 KiB and 64 variables; `cwd` is relative and may not contain `..` |
| `url` | HTTP | `https`, or `http` to `localhost` or a loopback address |
| `runOn` | both | `workspace` (default). `ui` is recognized and reported as unsupported |
| `enabled` | both | `false` switches the server off |
| `auth` | both | `none`, `bearer` (HTTP), `header` (HTTP, `name`), `env` (stdio, `variable`), `oauth` (HTTP, optional `clientId`, `scopes`). All but `none` need a `credentialRef` |
| `timeoutMs` | both | 1 to 600000 |
| `tools` | both | `include` and `exclude` lists of original tool names |
| `toolCategories` | both | `read`, `write`, `execute` or `network` per tool |

### Secrets

Files hold references, never secrets. A server is rejected when:

- a variable whose name contains `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIAL` or `AUTH` is set;
- an argument gives a value to a flag with such a name (`--api-key=...`, `--token ...`) or spells out
  an `Authorization` or `Bearer` header;
- a URL, argument or variable holds a URL with user information (`postgres://user:password@host`) or
  a secret query parameter;
- a value has the format of a well-known token, including a JSON Web Token;
- it has inline `token` or `headers` fields.

## `capabilities.json`

<!-- example: capabilities -->
```json
{ "schemaVersion": 1, "disabledServers": ["unused"], "settings": { "defaultProfile": "review" } }
```

`defaultProfile` is the only setting. Every file that names one applies, and each can only narrow:
a name is looked up in the scope of the file that says it, so a project cannot widen your global
default by redefining the profile. A name with no usable profile allows nothing.

## Precedence

- A definition replaces the whole definition of the same id from a lower scope. Fields are never
  merged.
- `disabledServers` switches off the definitions at its scope and below. A higher scope brings the
  server back only with a full definition that says `"enabled": true`.
- A rejected definition still replaces the ones below it. When a whole file cannot be read, the
  servers it could override are blocked until it is fixed.
- A definition file that exists but is not read (a link out of the folder, not UTF-8, too large, or
  past the limit of what is sent) also replaces the ones of its name. When a definition directory is
  not read completely, every definition below it that it could override is invalid.
- With several workspace roots, a project definition belongs to its root. When an id is defined
  in more than one place, each project entry is exposed as `<id>-r<tag>` and a global one keeps the plain id. The tag is six hex
  digits that come from the folder's path, so it stays the same when folders are reordered. A long id is shortened so that the
  whole name fits in 32 characters. Copy the name from the Capabilities page when you write a profile selector. A global server switched off by one root is off for the
  window.

## Tool names

An upstream tool is exposed as `mcp__<server>_<tool>`, at most 64 characters of `[A-Za-z0-9_-]`.
When the name must be changed, shortened or would collide, it ends in six hex digits of a hash of
the original name.

Custom tools and workflows are exposed as `custom__<name>` and `workflow__<name>`. When several places define the same name,
each project definition also gets `-r<tag>`. If the result is longer than 64 characters, the name is
shortened and gets six hex digits of its hash before `-r<tag>`.

## `capabilities.lock.json`

<!-- example: capabilities.lock -->
```json
{
  "entries": {
    "bundle:review": {
      "files": {
        "rules/style.md": "sha256:aa1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0"
      },
      "source": "project"
    },
    "mcpServer:shadcn": {
      "definitionDigest": "sha256:0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0",
      "package": { "name": "shadcn", "registry": "npm", "version": "4.0.0" },
      "source": "project"
    }
  },
  "protocol": "2026-07-28",
  "schemaVersion": 1
}
```

`package` and `tools` (descriptor digest per tool) are optional. A server must not be activated
until its entry is resolved again when its definition digest differs from the entry, or when the
entry has a `package` and `args` do not name exactly `name@version` (`shadcn@4.0.0` here), as an
argument of its own or as the runner's package option (`npx --package=shadcn@4.0.0`,
`uvx --from=pkg@1.2`, `pipx run --spec=pkg@1.2`). So a
locked package needs a stdio server with a pinned argument. `package.integrity` is informational:
CodeMCP does not download the package and does not verify it. A lockfile holds no paths or secrets,
and it does not grant trust.

A `bundle:<name>` entry records an installed bundle: `source` and `files`, the digest of each
written file by its path relative to the configuration directory. It has no `definitionDigest`,
`package` or `tools`, and it never blocks a server.

## Definition directories

| Path | Defines |
| --- | --- |
| `rules/<name>.md` | instructions added to the context |
| `prompts/<name>.md` | a prompt template |
| `agents/<name>.json` | an agent definition for a [subagent](../guides/subagent.md) run |
| `tools/<name>.json` | the custom tool `custom__<name>` |
| `workflows/<name>.json` | the workflow `workflow__<name>` |
| `profiles/<name>.json` | a filter over what a session sees |
| `bundles/<name>.json` | definitions to import on request |
| `plugins/<name>.json` | metadata about a plugin, never executed |

`<name>` is 1 to 48 characters of `a-z`, `0-9` and `-`, not starting with `-`. A file is at most
64 KiB, and a directory holds at most 64 files of its kind. A higher scope replaces the same name as
a whole, including with a file that is rejected. Every kind accepts `enabled` (default `true`).

JSON definitions need `"schemaVersion": 1` and a `description` of 1 to 1024 characters. Markdown
definitions start with optional front matter between `---` lines, limited to `key: value`, inline
`[a, b]` lists and `- item` lists.

### Rules and prompts

`rules/style.md`:

<!-- example: rule -->
```markdown
---
description: House style
order: 10
globs: ["src/**"]
---
Prefer early returns.
```

`prompts/review.md`:

<!-- example: prompt -->
```markdown
---
description: Review a change
arguments: [target, focus?]
---
Review {{target}}. {{focus}}
```

A rule accepts `description`, `order` (default 100) and `globs` (informational). Rules are joined by
scope, then `order`, then name.

A prompt needs `description` and may declare `arguments`; a trailing `?` makes one optional. The body
may only use `{{name}}` of a declared argument. Substitution happens once: a value that contains
`{{...}}` stays as written.

### Agents

<!-- example: agent -->
```json
{ "schemaVersion": 1, "description": "Reviews changes", "prompt": "Review the diff.",
  "scopes": ["read"], "profile": "review", "rules": ["style"], "skills": [] }
```

`scopes` (`read`, `write`, `execute`, `network`, `control`) is an upper bound, never a grant.
`backend` is still accepted so that existing files load, and has no effect. `rules` names rules of the workspace; their text is added to the agent's prompt and no other
definition rule reaches it. `skills` names skills (exact or `prefix*`); the agent is shown and may read only those.
Leaving a member out filters nothing, an empty list removes all. A named rule or exact skill that does not exist
refuses the start of the run.

### Custom tools and workflows

<!-- example: tool -->
```json
{ "schemaVersion": 1, "description": "Search the docs",
  "inputSchema": { "type": "object", "properties": { "q": { "type": "string" } } },
  "tool": "search_text", "arguments": { "query": { "$arg": "q" }, "glob": "docs/**" } }
```

A custom tool only calls an existing native or upstream tool, under that tool's own permissions.
`{"$arg": "x"}` is replaced by the typed value of the input property `x`; a member whose argument
was not given is left out. Strings are never interpolated. `inputSchema` may only reference itself.

<!-- example: workflow -->
```json
{ "schemaVersion": 1, "description": "Find a symbol and read the first match",
  "inputSchema": { "type": "object", "properties": { "q": { "type": "string" } } },
  "steps": [
    { "id": "find", "tool": "search_text", "arguments": { "query": { "$arg": "q" } } },
    { "id": "open", "tool": "read_file", "dependsOn": ["find"],
      "arguments": { "path": { "$step": "find", "pointer": "/matches/0/path" } } }
  ] }
```

A workflow has 1 to 32 `steps` of `{id, tool, arguments, dependsOn, onError}` (`onError` is `stop`,
the default, or `continue`), `maxConcurrency` 1 to 4 (default 1) and `timeoutMs` up to 600000.
`{"$step": "id", "pointer": "/json/pointer"}` reads the result of a step it depends on, directly or
indirectly. Cycles are rejected. Neither kind may call `custom__*` or `workflow__*`, and a workflow
step may not call `subagent_*` or `execute`.

### Profiles

<!-- example: profile -->
```json
{ "schemaVersion": 1, "description": "Read only", "include": ["read_file", "search_text", "mcp__gh_*"],
  "exclude": ["mcp__gh_delete*"], "skills": [], "rules": ["style"] }
```

A selector is an exact name or `prefix*`. `include` and `exclude` filter tools. `skills`, `prompts`
and `rules` filter those only when present; an empty list removes all.

A profile never takes away `search`, `execute`, `wait` or `workspace_info`. Leaving `execute` out keeps the tool listed, so that it can still call other tools, but it no longer runs code.
After a gateway restart, a caller that a saved choice or a default profile may narrow is answered "capabilities not
synced yet" until the window has sent its files again.

A choice is for the definition you chose, not only its name. When a project defines a profile of the same name, or the
chosen project profile changes or goes away, only the fixed tools are kept and the diagnostics say so, until you choose
again or the definition is back as it was. A global profile stays chosen when you edit it, as only you write that file.

### Bundles

<!-- example: bundle -->
```json
{ "schemaVersion": 1, "description": "Review setup", "version": "1.0.0", "license": "MIT",
  "files": [{ "path": "rules/style.md", "content": "Prefer early returns." }],
  "servers": { "docs": { "transport": "streamableHttp", "url": "https://example.com/mcp" } } }
```

A bundle needs `version`, `license` and `files` (`{path, content}`, paths as in the table above,
except `bundles/`), and may hold `servers`, `requires` (names) and `digest`. Every file must be
valid on its own. `digest` is `sha256:` of the bundle without that field, as compact JSON with
sorted keys; a bundle that does not match its `digest` is refused. A bundle carries no hooks or
executables, and reading it activates nothing.

### Plugins

<!-- example: plugin -->
```json
{ "schemaVersion": 1, "description": "Lint helpers", "version": "0.1.0", "license": "MIT",
  "homepage": "https://example.com/lint" }
```

A plugin file is metadata only: `description`, `version` and `license` are required, `homepage` is
an optional `http` or `https` URL. It is listed as disabled whatever `enabled` says. CodeMCP loads
no code for it and runs nothing.
