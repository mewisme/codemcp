# Multi-root workspaces

One VS Code window is one workspace, however many folders it has. CodeMCP activates the whole window; each call targets one folder of it.

## Root ids

`workspace_info` lists every folder with `index`, `name`, `uri` and `id` (`r1:…`), plus `rootTopology` (`t1:…`), a token of the current folder order.

- `id` follows the folder through reorders. A moved or renamed folder is a different root.
- `index` is the position in the list and changes when folders are added, removed or reordered.

## Choosing a root

Tools that accept `root` also accept `rootId` and `rootTopology`.

| Call | Folders: one | Folders: several |
|---|---|---|
| Read, no selector | that folder | folder 0 |
| Write, execute or control, no selector | that folder | refused (`InvalidRequest`) |
| `rootId` | that folder | that folder |
| `root` alone, read | that folder | folder at that index |
| `root` alone, write, execute or control | that folder | refused; add `rootTopology` or use `rootId` |

An unknown `rootId` or an outdated `rootTopology` fails with `WorkspaceChanged`; call `workspace_info` again. `root` and `rootId` that disagree fail with `InvalidRequest`.

Code running in `execute` inherits the folder of the `execute` call. Naming another folder is allowed and is approved on its own.

## When folders change while work is in flight

A call is bound to the folder list it was admitted against. If the folders change before it runs, it fails and nothing runs; a waiting approval prompt is withdrawn. Records that outlive a call (shell and eval sessions, processes, test reports, commit plans, drafts, recorded changes, diffs) keep their folder, not its index, and are refused once that folder is closed. A commit plan or draft never applies to another checkout, even one with identical content.

Adding or removing folders still changes the workspace identity and ends the activation, as before.

## Nested folders

When one folder contains another, results are relative to the folder you asked about. Where CodeMCP has to choose (for example an LSP location), the innermost folder wins. A path policy of a managed agent must allow a file through every folder that contains it.

## Managed agents: per-folder paths

`policy.paths` accepts `roots`, keyed by root id or by a folder name that only one folder has:

```json
{
  "deny": ["**/*.pem"],
  "roots": {
    "frontend": { "write": ["src/**"] },
    "backend": { "write": [] }
  }
}
```

The top-level lists apply to every folder. When `roots` is present, a folder must also pass its entry, and a folder without an entry is denied. This confines the file tools only, not commands, tests or the debugger.

## Project context, skills and MCP servers

- `project_context` labels every source with its folder and shares its budget between folders; `rootId` limits it to one.
- A project skill name that several folders define is refused without a `root` or `rootId`.
- MCP server ids defined in several folders get a suffix derived from each folder's path, so a reorder does not move an alias to another project.
- `codemcp://git/roots/{rootId}/diff`, `/status` and `/commits/{sha}` read a chosen folder; the unqualified Git resources read folder 0.

## Workspace and project stores

Memory and plans belong to the workspace by default: the set of folders. Opening `A` alone and then `A` with `B` are two workspaces with separate stores, and nothing is copied or merged between them.

The `memory_*` and `plan_*` tools (except `plan_mode_enter`) accept `project`, a root id. It uses the store that folder has when it is opened alone. Managed agents, permissions and credentials stay with the workspace.
