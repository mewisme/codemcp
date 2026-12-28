# Activity and call history

**Language:** English · [Tiếng Việt](../vi/guides/activity-and-call-history.md).

![Activity & Approvals in the Control Center: capture settings, filters and the live call list](../images/activity-call-history-dark.png)

**Control Center → Work → Tools & data → Activity & Approvals** is the record of what AI clients did through CodeMCP: who called which tool, with what input, what CodeMCP returned, what approval was involved and when. It is a *local, private* record for you. No MCP client, remote caller, subagent or `execute` cell can read, change, export or clear it, in any permission mode including Full Control (the `trace.*` requests exist only on the authenticated window connection; they are not tools, resources or prompts).

## What is recorded

For every tool call that reaches the gateway, from any ingress (local HTTP, OpenAI tunnel, Cloudflare tunnels) and from `execute` code and subagents:

| Part | What you see |
| --- | --- |
| Request | Tool, category, caller, ingress, time, a short safe summary, and the **input** the caller sent (credentials masked), recorded *before* any permission check, so a refused call still has its record; `search` runs nothing and leaves no record |
| Policy | Permission mode, the approval step (waiting / allowed once / for the session / by the mode / denied) |
| Result | The result **as the gateway returned it to the MCP layer** (content and structured content), or the error. It is recorded when it is returned and is never rebuilt by reading your files again. For a call that names a credential file, and under *Metadata only*, only the error's code is kept |
| Outcome | `completed`, `failed`, `refused`, `cancelled` or `unknown`; the duration |
| Links | Calls made by an `execute` cell are children of that call; the change records of an edit and the execution log of a command are linked by operation id; a call that starts a process, test run, debug or browser session names it, and that call ending says nothing about the resource ending (Operations tracks it) |
| Timeline | Request received, bound to the workspace, approval requested, dispatched, finished (and "recovered after a restart: outcome unknown") |

Each of input and output carries a **capture state**, shown in words: *Captured*, *Captured, secrets masked*, *Cut at the size limit*, *Withheld: credential content*, *Not captured: capture is metadata only*, *Not available*, *Lost: the recorder was busy / storage failed*. A state is never silently upgraded: "no data" and "not captured" are different things on screen.

## What is not recorded, and what cannot be known

- **Credentials.** Values under keys such as `password`, `token`, `secret`, `authorization`, `cookie`, `api_key`; bearer tokens, JWTs, well-known token prefixes, private-key blocks, URL passwords, `name=value` secrets and whole `Authorization`, `Proxy-Authorization`, `Cookie` and `Set-Cookie` headers (every scheme, parameter and cookie, up to the end of the header) are masked before anything is written, also inside text that is itself JSON. A call whose arguments name a credential file (`.env*`, `.npmrc`, SSH keys, `*.pem`, `.git/config`, …) has its input and output withheld entirely. Image and other binary data is never stored. These rules also hold in debug capture. **Masking is pattern based: a secret in a format none of the patterns knows, inside free text, is not detected.** Read an export before you share it.
- **Delivery.** The gateway records what it returned. It cannot see whether the client received it, so delivery is shown as *not observable*.
- **Output of a running command.** The masked stdout/stderr stay in the existing execution log (Operations); the call links to it. They are not copied into the history.
- **Shell side effects.** A program can change files outside the editor. CodeMCP lists the changes it observed for editor-mediated edits and says explicitly when a call's file changes cannot be observed completely.
- **History from before this feature**, and anything recorded while capture was off. The old in-memory audit list (`audit.list`) is still served for compatibility and is not migrated.
- Honest limit: a process running as your OS account can read the store's files. The store is in the gateway's private state directory (mode 0700/0600 on Linux and macOS; on Windows it inherits that per-user folder's access control, which CodeMCP does not verify itself). It is not tamper-proof.

## Capture settings

**Capture settings…** (also *CodeMCP: Call History Settings*):

| Mode | Stores |
| --- | --- |
| **Safe full trace** (default) | Input and result of each call with credentials masked or withheld, up to 256 KiB per payload |
| **Metadata only** | Who, which tool, outcome, time. No input or output |
| **Debug capture (30 minutes)** | Payloads up to 4 MiB; reverts to safe full trace by itself, even if no window is open. Credentials are still never stored |

Retention: finished calls are kept 30 days (7/30/90/365), at most 50,000 calls and 256 MiB (64 MiB to 4 GiB); the oldest finished calls go first, running calls never. The store is swept at start, hourly, and as it grows. When payloads arrive faster than they can be written, the newest ones are marked *Lost: the recorder was busy* and the calls themselves are kept. A change applies to new calls only.

## Live view

The list updates as calls happen: no Refresh, no polling. **Pause display** freezes what is drawn (recording and the stream go on; the button shows how many calls arrived); **Resume** catches up. Hiding the tab unsubscribes; coming back resumes from the last position, or tells you in a *History gap* banner what could not be replayed (the list is then reloaded from the store). **Open live log** opens an output channel that appends one line per event while it is open (no input or output text in it).

The newest 100 calls are read first, and **Load older calls** reads the next 100 by cursor, down to the oldest call in the store. The page holds at most 5,000 calls: past that, the newest ones leave the list as older ones arrive, and **Show the newest calls** goes back to them. The status and scope chips and the search box filter in the gateway, so they apply to every page, not only to what is loaded. A call opens its details (input, output, changes, timeline, artifacts) in its own tab. The Caller column shows the OAuth client name when the gateway knows it, otherwise what the transport stands for. Counts are over the whole store, not the visible page.

## Details, export and clearing

Select a call: **Overview**, **Input**, **Output**, **Changes**, **Timeline**, **Artifacts**. Long content shows a short excerpt; *Open full text* opens a read-only editor document (paged, capped at 4 MiB). Captured text is drawn as plain text, never as markup.

A Code Mode `execute` run opens on its **Source**: the code it was given (JavaScript, TypeScript or Python) with its runtime and session, followed by the result; input, output and error stay available as JSON. In the preview the middle of a string literal longer than 100 characters is folded (**Show strings** / **Fold strings**), keeping both ends and all the code around it, and long output is collapsed until you choose **Show all**. **Open code**, **Open input JSON** and **Open output JSON** open read-only, typed editor documents, and Copy takes the whole stored text, not the folded preview. It is the stored copy: secrets stay masked, and when the stored input is incomplete or was not recorded no source is shown rather than rebuilt. Calls made with `execute` and `action: "call"` are shown as the tool they called. Approval pages always show the code exact and unfolded.

- **Export…** writes a JSON file to a path you pick in a save dialog: calls only, or calls with stored content (masked again on the way out). It holds every call that matches the scope, status and search on screen. The file ends with a manifest (count, what was applied), and it is written only when the whole export succeeded. Nothing is uploaded.
- **Clear history…** deletes finished calls of this workspace or of all workspaces after a confirmation. Running calls are kept and no work is stopped. Clearing all workspaces also deletes the databases that were set aside as damaged. Clearing everything starts a new store epoch: a page or call that still holds an old position gets a gap, never someone else's data; a late result of a cleared call is dropped, not re-created. Deleted rows are overwritten in place; copies you exported or file-system backups are not touched.

## Storage, restart and failure

Two SQLite files in `<state dir>/trace/` (`trace.db`: calls, events, policy; `trace-payload.db`: masked payload text). Sequence numbers are durable and never reused. A call that was open when the gateway stopped is shown as **Outcome unknown** after restart, never as completed. A damaged database is set aside (`*.corrupt-<time>`), not deleted, and a new one starts. The copy lives no longer than the history would have: it is removed after the retention period, or when you clear all workspaces. The full integrity check runs after start, so damage it finds is shown as *Recording is degraded* and the database is set aside at the next start. A database that cannot be opened for another reason (locked, full disk, I/O error) stays where it is. If writing fails or the queue is full, tool calls are not delayed or failed: the Activity page shows *Recording is degraded* with the number of lost events, and a gap event is written once storage works again. If the store cannot be opened at all, the page says history is not being recorded.

The gateway runs on the host that runs the workspace, and the history stays in its state directory there. In a remote window (WSL, SSH, container) that is the remote machine, not the computer you sit at: the recorded input and results are on the remote host, which other people may share. Your local windows and each remote host keep separate histories.

## For developers

- Capture is one place: `HubBackend::run_with` (`crates/gateway/src/backend.rs`), which every ingress and the `execute` bridge go through. `crates/gateway/src/trace.rs` lists every advertised tool in `COVERAGE` (a test fails for a new unclassified tool) and serves the `trace.*` window requests: `trace.list|get|payload|subscribe|unsubscribe|health|policy.get|policy.set|clear|export`.
- The store is `crates/trace` (`TraceStore`, `redact`). Live events are `trace.events` batches `{after, upTo, epoch, events}`; a receiver accepts a batch only when `after` equals its cursor.
- The window side is `extensions/codemcp/src/ui/trace-feed.ts` (state machine), `presentation/activity-page.ts` (blocks) and `trace-vscode.ts` (commands and the read-only document provider).
