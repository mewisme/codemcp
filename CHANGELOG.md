# Changelog

All notable changes to CodeMCP for VS Code (the default branch; `legacy` holds a discontinued, unrelated product). Release tags are `vX.Y.Z`; tags ending in `-legacy` belong to that product.

## Unreleased

## 0.6.1 - 2026-12-30

### Changed

- **A Cloudflare Quick Tunnel now gives the same permissions as a Named Tunnel.** It was limited to reading. A managed token allowed on Quick can now write, run commands, use the network and control CodeMCP if it was granted that. The per-run system token shown when the tunnel starts still only reads. **If you gave such a token more than Read, it takes effect now**: review your tokens. The workspace permission mode and approvals still apply.
- The OAuth Quick Tunnel also accepts managed tokens allowed on Quick, as a Named Tunnel in OAuth mode does.

## 0.6.0 - 2026-12-29

### Added

- **Packages for Linux arm64 and Intel Macs** (`linux-arm64`, `darwin-x64`), next to Windows x64, Linux x64 and Apple silicon.
- **Long commands go on in the background**: a `run_command`, `test_run` or `execute` cell still running 45 seconds after it arrived returns `running` with a `callId` and its latest output instead of being cut off by the client. Follow it with `wait` (`action: call`), stop it with `process_cancel` (`callId`) or Stop in Operations. A client that cancels the request after it received that answer no longer stops the call; before the answer it still does. A cell answered this way keeps its `tool.*` calls, unlike one started with `background: true`. Without `timeoutMs` such a call may run 10 minutes instead of 2, also under an "allow this command for the session" grant.
- **Subagent**: MCP clients can give one bounded job to a model you configured, with `subagent_start`, `subagent_get`, `subagent_list`, `subagent_wait`, `subagent_cancel` and `subagent_capacity`. A run works with the rights of the client that started it, narrowed by the scopes it asked for, your ceiling and the paths you deny. Every start and every tool call that needs approval still asks you. A run has a budget of requests, tool calls, tokens and time, and is not kept after the gateway restarts. Subagents are off until you turn them on. See [Subagent](docs/guides/subagent.md).
- **`subagent()` in `execute`**: Python and JavaScript cells can start runs and wait for their results. Runs a cell started end with its call.
- **One Subagent page** in the Control Center, with **Runs**, **Models & Providers** and **Routing & Limits**.
- **Delete the old sign-in profile**: the Browser page lists the browser profile that earlier versions used for ChatGPT and Gemini sign-ins, and can delete it.

#### Control Center and pages

- **CodeMCP: Open Extension Page** command, offered wherever an update of CodeMCP is what fixes the problem.

#### Files and search

- `search_text` and `ast_search` report `filesTruncated` when the glob holds more files than they search, and `ast_rewrite` reports `truncated`, `filesTruncated`, skipped files and missing grammars, so a partial result is no longer taken for a complete one.
- `project_context` in `delta` mode lists sources that have become empty in `emptied`.
- Edit results carry `revisionAfter`, and `changedOnSave` when saving (for example format on save) changed more than the edit.

#### Git and reviews

- `git_hunks` and `review_diff` name the files whose editor text is not saved and therefore not part of the result (`unsaved`).
- Reviews have two more verdicts: `outdated`, when the line of a P0 or P1 finding changed or moved since the review, and `incomplete`, when something was not reviewed. `problems` says what.

#### Embedded shell

- `rg --sort` and `--sortr` order files by `modified`, `accessed` or `created` time, over all operands together. An unknown key is an error.
- `rg --no-ignore-files`.

#### `execute` and runtimes

- Resources: `sourceTruncated: true` in a `resource_read` result (`codemcp/sourceTruncated` in the `_meta` of a native read) says that the tool behind a resource cut its answer, so its text is only the beginning. `changes_list` reports `truncated` when older changes were left out.

#### Approvals and calls

- A client that cancels a request in its MCP session now stops the call when it is already running, not only while it waits for approval.
- After you activate another workspace in VS Code, OpenAI tunnel and bearer clients are told: their reads carry a notice and their first call that changes something is returned once without running. Until now only a switch from Telegram did this.

#### Windows, gateway and connections

- Before you switch the active workspace to another window, CodeMCP names the processes, debug sessions, browser sessions, kernels and subagent runs that the switch ends.
- **Reconcile** also works on an active workspace: it clears calls whose outcome is unknown so that the workspace can be released. Calls that still run are not touched.
- The browser page that waits for your approval and the approval page in VS Code show the same short code, so you can tell your own OAuth request from one somebody else started. The approval page also shows when the request started and where it came from.
- Diagnostics lists when each MCP client last connected and last asked for the tool list, and what it was refused.
- **Use my own HTTPS URL** also asks for the local port, so a port another program uses can be changed.

#### Activity, plans and memory

- The review page of a work plan lists what changed in the ledger since the approved version, next to the changes of the text.
- **Activity & Approvals** has **Show the newest calls** to return from far back in the history.

#### Packages

- Each package now contains `THIRD_PARTY_LICENSES.txt`, with the licence text of every npm package and Rust crate built into it.
- An invalid `codemcp.terminal` setting now shows a warning that names the setting, what it accepts and the value that is used instead.
- **CodeMCP: Delete Local Data** deletes the call history, memory, settings, browser profiles, downloaded programs and saved keys of CodeMCP on this machine, after asking. Uninstalling the extension keeps them; the storage page says where they are.
- The bundled shell has `rmdir`, `seq`, `realpath` and `readlink` on every platform, so scripts that use them also run on a Windows machine without Git's Unix tools on `PATH`. The guide for the model lists every bundled command and says that `chmod` and the bundled `uname` exist on Linux and macOS only.
- The live view of a browser has a "Try again" button after it ended or could not start, and opening it again restarts it.
- Manage Memory lists memories beyond the newest 100: "Show older memories" loads the next ones, also from the stores of the folders of a multi-root window.

### Changed

- **Breaking: `agent_*` tools are replaced by `subagent_*`**, without aliases. A run takes one task and returns one result: there are no follow-ups, fan-out, claims or child agents. Clients that keep the tool list must fetch it again.
- **Model endpoints are kept on their own**: endpoints, saved providers, routing and limits are taken over once when the gateway starts. API keys stay in VS Code's secret storage under the same ids, and nothing has to be entered again. The old files are left unchanged. If the old and new settings contradict each other or cannot be read, the page says so and nothing is overwritten.
- **Commands renamed**: `codemcp.managed.*` and `codemcp.backends.*` are now `codemcp.subagent.*` and `codemcp.models.*`.
- **`wait` replaces `approval_wait`**: `wait` with `action: "approval"` does what `approval_wait` did. `action: "workspace"` waits until another workspace is active or a handoff ends; pass the `generation` you know from `workspace_info`, so that no change is missed. There is no alias: refresh the tool list of your client.
- **One waiting time**: the new setting `codemcp.timeouts.waitSeconds` (120 by default, 10 to 600) is how long CodeMCP waits for an approval and for running calls in a workspace handoff. It replaces `codemcp.approvals.timeoutSeconds`; a value you set there is moved. It applies when the gateway next starts.
- **Code mode lists two tools**: the tool that waits for approvals is no longer public beside `search` and `execute`. Like every other native tool it is called with `execute` and `action: "call"`, and a `pending_approval` answer names that exact call in `next`. Direct mode is unchanged. Refresh the tool list of your client: until then its calls wait for your decision inside the request.
- **Resources of the code runner are named after `execute`**: `codemcp://eval/kernels` is now `codemcp://execute/kernels`, and the guides `codemcp://help/eval/...` are `codemcp://help/execute/...`. The old addresses no longer work; the `codemcp.eval.*` settings are unchanged.

#### Files and search

- Files that are not UTF-8 are read with `lossy: true`, and `edit_file`, `edit_lines`, `ast_rewrite` and `lsp_rename` refuse them. Before, an edit replaced every other character of the file.
- `ast_rewrite` refuses a replacement that uses `$X` for a `$$$X` capture or the reverse. Before, it deleted the captured code.

#### Git and reviews

- `git_diff` and `git_show` no longer show the content of tracked credential files: the files are named in `withheld`, and text that looks like a secret is masked in the rest of the patch.
- `git_show` and `review_commit` accept a single commit only; ranges and ids of other objects are refused.
- In a workspace folder that lies inside a larger repository, the Git tools show and commit only changes of that folder, with paths relative to it.
- `review_diff` also reviews new files that Git does not track yet (except with `against: "staged"`).
- Every label of an experiment starts without the ignored build output of earlier labels.

#### Commands and output

- `run_command` with `session`: a call that names `cwd` now runs there, also when the session already exists. Before, the directory was ignored after the first call. A call without `cwd` runs where the session is; its approval says so instead of naming the workspace root, and its result has no `cwd`.
- With `shell: native` on Windows, a command with several lines is refused, because cmd.exe ran only the first line and reported success.
- `cat` on a source file or manifest returns the whole text up to 16 KiB. A longer source file keeps its beginning and end with a marker, instead of an outline that could leave out declarations.
- Setting a breakpoint with a condition or a log message asks for approval every time, because the debugged program evaluates both; a session permission for breakpoints covers plain ones only.

#### Embedded shell

- On Windows: `ls` without `-a` hides `.env`, `.git` and other names that start with a dot, as on every other platform, and lists files that only carry the hidden attribute.
- `rg` finds the files ripgrep finds. `.gitignore` applies only inside a Git repository and stops at a nested one, `.rgignore` and the `.ignore` files of all parent directories are read, `-g` globs outrank ignore files and hidden names, and `--hidden` includes `.git`. The `--no-ignore-*` and `--no-require-git` options now work.
- Text is UTF-8 when `LC_ALL`, `LC_CTYPE` and `LANG` are all unset, as on Windows, so `grep -i`, `.`, `[...]` and `-w` handle Vietnamese and other non-ASCII letters. `LC_ALL=C` still selects bytes.
- `${#x}` and `${x:offset:length}` count bytes when `LC_ALL`, `LC_CTYPE` or `LANG` names a locale that is not UTF-8, for example `LC_ALL=C`. Without these variables they still count characters.

#### `execute` and runtimes

- A tool of an MCP server or a workflow that reports an error now raises `ToolError` with the code `ToolFailed` in an `execute` cell. Until now the script went on as if the call had succeeded.
- Python integers beyond ±(2^53 - 1) are refused as tool arguments of a cell instead of being rounded, and are shown as strings with every digit in results.
- `pool.subagent` in a JavaScript cell refuses unknown options and `signal` at once.
- Resources: `codemcp://git/diff`, `codemcp://git/commits/<sha>` and `codemcp://changes` return as much as their tools can give (1 MiB, 1 MB, 100 changes) instead of the tools' smaller defaults.
- Runtimes & Assets: an interrupted download of Bun, Python or Camoufox is kept and continued later, also after the window was closed. Retries are only counted while a download makes no progress. **Cancel download** deletes what was fetched; a part nobody continues is deleted after 7 days.
- A kernel starts on the installed Bun or Python while an update downloads, in this window or another, instead of waiting for it.

#### Approvals and calls

- Tool schemas and help pages now state the sizes an approval can show, so clients no longer lose a call to a limit nobody told them: commands up to 1500 characters and 30 lines, working directory 512 characters, 10 edits per call with 400 characters each, 300 characters per `browser_type` call, 1500 characters per debug expression and 4000 characters per subagent task. The limits themselves did not change.
- A call with an argument over its size limit is answered with the argument's name and the limit, without repeating the whole text.
- Revoking a client, or its token or grant expiring, now also stops what it has running: calls, processes, test runs, debug sessions, shells, code kernels and browser sessions.
- A subagent run that is cancelled, fails or is interrupted stops its command in flight and the processes it started. A completed run leaves its processes to the client that started it.
- A client that lost its connection during a call that needed no approval and repeats the call gets the running call or its result instead of starting a second one.

#### Windows, gateway and connections

- Processes, debug sessions and kernels of the active workspace keep running when the window that started the gateway is closed or reloaded, and when the gateway is restarted. They stop if the workspace is not active again afterwards, or if no gateway is back after 20 seconds.
- `codemcp.openai.enabled` is now a user setting. A workspace's `.vscode/settings.json` can no longer turn the OpenAI tunnel on or off; a value set there is ignored.
- VS Code windows and profiles that share the gateway no longer overwrite each other. A window that connects sends only what you set in that editor, and it does not replace what another open editor set. The Connections page shows a connection that is on because of another editor, with a button to turn it off.
- OAuth no longer leaves the address of your Named Tunnel by itself while clients are authorized for it. When the tunnel is stopped, refused or gets another hostname, OAuth waits and says so; **Use another address…** moves it after you confirm that every client must connect again.
- The reminder to refresh a client's tool list says only what CodeMCP saw: that the client has not fetched the current list, or that it connected without asking for it.

#### MCP servers and capabilities

- A chosen capability profile stands for the definition you chose, not only its name. When a project defines a profile of the same name, or changes the project profile you chose, only the fixed tools are kept and the diagnostics tell you, until you choose again. Editing your own global profile needs no new choice.
- A project definition that exists but cannot be read (a link out of the folder, not UTF-8, too large, or too many files) is invalid. The global definition of the same name no longer takes its place without a word.

#### Subagent

- A subagent run whose key is refused, whose account has no permission, quota or credit left, or whose model does not exist goes on with another account or the next model of the list. Only when nothing is left does it fail.
- `subagent_start`, `subagent_get`, `subagent_list`, `subagent_wait` and `subagent_cancel` show `detail`: why a run ended, or what it waits for. The `subagent()` helper of `execute` cells has it too.

#### Browser

- `browser_images` returns at most 600 KB of image data in one answer (and per image, `maxBytes`), and says which images were left out and why. The earlier limits were larger than any answer could carry.
- `browser_extract` reads a number only when the element's name holds exactly one. A range, `5 of 10` or a date gives null, and so does a value with a fraction read as an integer.
- Several live views of the same browser tab share one capture, so closing one no longer freezes the others.

#### Telegram

- Confirming a stop, a workspace release or switch, or a browser action answers the tap at once and shows the result in the same message when it is done. One such action runs at a time per account.

#### Activity, plans and memory

- An export of the call history holds every matching call, without the former limit of 4,000 calls or 8 MiB. The manifest is at the end of the file and no longer has `truncated`.

#### Control Center and pages

- **Subagent permission ceiling**: changing it shows the current, added and removed permissions, what they allow and which runs are cancelled. The ceiling is the most a run may ask for, not a grant.
- **OAuth consent** shows the comparison code once, marks which permissions the client asked for and which are additional, and keeps a summary of what will be granted next to Approve.
- **Command and change approvals** show the exact command once with translated facts, keep the raw gateway lines under "Gateway details", and show diffs with old and new line numbers and the +/− sign apart from the code.
- **Switching the workspace** from another window names both workspaces, lists what will be stopped and which calls are waited for, and the button says what it stops.
- **Choices of two or three options** sit under the setting's description and become a dropdown when the labels do not fit. The Bun release channels are now "Latest", "Pin version" and "Installed only".
- **Capabilities** with nothing configured shows one state with Import configuration and Add server.
- **Browser live view** centres its ended and unavailable messages, offers to reconnect only to a tab that is still open, and offers Open Browser when no session is left.

#### Documentation

- The descriptions of the Auto Execute and Trusted Workspace permission modes now say that code cells and scripts in web pages also start without asking.

#### Packages

- The Linux package now runs on x64 systems with glibc 2.17 or newer. Before, it needed glibc 2.38, which Debian 12 and Ubuntu 22.04 do not have.
- A subagent run started in another workspace is marked, and its idempotency key is refused there.
- Before downloading Camoufox, Bun or Python, CodeMCP checks that the archive and the unpacked program fit on the disk.
- Clean up, and the regular background cleanup, also delete versions and state files that an interrupted install left behind.
- Browser tools: a character key is refused while focus is in a frame of another site, where a password field cannot be ruled out.
- Browser tools: `browser_evaluate` and `browser_init_script` refuse a script that starts with `mw:`; use `mainWorld`.
- When a store that all clients share is full (drafts, commit plans, edit proposals, stored output, idle `execute` kernels), a client that adds more loses its own oldest entry first, not another client's. Refusals because of a shared limit say that it is shared.
- Images that a tool returns to an `execute` cell now have their own limit (900 KiB of base64 in total) next to the 256 KiB for text and data, so a screenshot reaches the cell. When some do not fit, the cell still gets the others and is told how many were left out.
- The data given to `log(message, data)` in a cell is shown with the result.
- `read_file` returns at most 512 KiB per call, and less when the text needs many escapes or anchors. Continue with `nextOffset` or `nextStartLine`.
- `write_file` no longer replaces a file that has unsaved changes in the editor unless the call names its version in `expectedVersion`.
- `rename_path` and `delete_path` refuse `.ssh`, `.gnupg`, `.aws` and `.git`, and nothing can be moved out of `.git`. The Git configuration of submodules and worktrees is now protected like `.git/config`.
- A finished result that nobody collected is given only to the chat session that made the call; another session that repeats the same call runs it again. An open approval is still shared.
- `experiment_prepare` and `experiment_run` run the command on the bundled bash engine, like `run_command`, instead of cmd.exe or `/bin/sh`. The results name the shell in `environment.shell`. A command written in cmd syntax must be written for bash.
- Experiments refuse a repository that defines Git filter programs other than git-lfs, as the Git tools do.
- `git_conflicts` reports `added by us`, `added by them` and `both deleted`, for example when both sides renamed the same file.
- `git_commit_plan` no longer takes `requirements.txt`, `CMakeLists.txt` or source files named after a license or changelog for documentation.
- `read_file`, `git_diff` and `git_show` publish at most 512 KiB for `maxBytes`, and `write_file` and `review_import` at most 700 KiB of text. Larger values were accepted before but could not pass the size limits of a request or an answer.
- Tool annotations describe what a tool does: tools that run code, the browser tools and `subagent_start` are marked open-world, tools that store a review or a commit draft are no longer marked read-only, and tools that end running work are marked destructive. Permissions and approvals are unchanged. Remote connectors must refresh their tool list once.
- The local HTTP endpoint and the OAuth and Cloudflare addresses refuse a modern `tools/call`, `prompts/get` or `resources/read` without a matching `Mcp-Name` header (base64-encoded names are read), and a legacy request whose `MCP-Protocol-Version` is not supported.
- One client can hold at most 64 legacy MCP sessions. A client that opens many no longer ends the sessions of others.
- Raising the subagent scope ceiling to write now asks first, like execute and network.
- The multimodal kind of work says that a subagent cannot see images.
- A client that presents a valid OAuth refresh token can renew its access while the shared request limit is used up; an invalid token stays limited. Behind your own proxy all callers share one limit, now stated in the guides.
- "Allow for the session" on `memory_save` covers only the same scope and kind, on `learn` only the same scope, and on `memory_update` only the same memory. `memory_delete` and `plan_delete` ask every time.
- `find_references` leaves the declaration out unless `includeDeclaration` is true, as its option says. A symbol that is used nowhere now shows no reference.
- `search_text` refuses a literal query with a line break and says that it matches one line at a time, instead of finding nothing.
- Embedded shell: `exec` runs bundled utilities (`exec cat file`, `exec "$@"`) instead of failing with 127, and the utility is preferred to a Windows program of the same name (`exec sort`).
- Embedded shell: functions that call themselves through subshells without end stop with the nesting error after 500 levels, and `FUNCNEST` counts calls across subshells, as in bash.
- In the bundled `find`, a file that a test cannot examine is an error: the exit code is 1. `-regextype` accepts `egrep`, `posix-egrep`, `awk`, `posix-awk`, `gnu-awk` and `findutils-default`.
- `fd --changed-within` and `--changed-before` read dates in the local time zone, and accept a date with its own offset.
- `ls` on Windows shows the same permissions, owner, inode and allocated blocks as `stat`.
- In the embedded shell, `fd -L` lists links that lead nowhere, and `rg -L` and `grep -R` report them and exit 2, as the original tools do.
- In the embedded shell, `/dev/tty` cannot be opened. On Windows a script that read it used to wait until the time limit.
- On Windows, the pipes behind `<(...)` and `>(...)` can be opened only by you and the system.
- In `awk`, `print | "cmd"` starts the command at the first write instead of collecting everything in memory until the pipe is closed, so `print | "head -1"` in an endless loop ends.
- `sed` writes nothing for `c` on a range that never ends, as GNU sed does.
- `rg -o` and `rg --vimgrep` print the context lines asked for with `-A`, `-B` and `-C`, and `rg` separates the groups of different files with `--`.
- A Telegram notification about a failed tool call says what ran and why it failed only to accounts that may read the call history. Other accounts get the tool name and the error code.
- Activity history checks its database after the gateway has started, so a large history no longer delays the start. Damage found this way is shown as degraded recording and the database is set aside at the next start.
- The key of a server that does not use OAuth is no longer removed by the sign-out command; it says that there is nothing to sign out of.
- A capability bundle that does not match its own `digest` is refused.
- The Control Center opens with a script about a third smaller: chart code that no page used is gone.
- Sidebar text follows the theme's own side bar colours, so a light theme with a dark side bar (or the reverse) stays readable.
- Ctrl, Shift, Alt and Meta held during a click, a move or a wheel step in the live view now reach the page.
- A long paste into the live view reaches the page whole; one that is too long is refused with a warning instead of being cut to 256 characters.
- An on/off setting whose stored value is not `true` or `false` counts as off, and the settings page shows it as off and names the problem.

### Removed

- **VS Code Insiders is no longer supported or tested**: CodeMCP supports Stable, from 1.82.0.
- **Website agents and account sign-in** for ChatGPT Web and Gemini Web, with the account pages and commands. Sign-ins saved by earlier versions stay on disk until you delete the profile on the Browser page.
- **Chat tasks**, with the tool `review_assist`, the **Agents** page and the `codemcp://agents` resources, and joining a plan session as a managed agent.
- Settings `codemcp.browser.agentMode` and `codemcp.providers.verifyInContext`, which only served these features.
- Telegram commands `/agents` and `/providers`. Runs are under `/subagents`.

### Fixed

- `rename_path` that changes only the letter case of a name (`a.txt` to `A.txt`) now renames it on Windows and macOS; it reported success and left the name as it was.
- **Workspace handoff waits for running work**: activating another window no longer aborts a command, write or network call that is still running. The call finishes with its result, and MCP server connections, browser sessions and agents of the workspace stay open until the lease really leaves. New calls are refused while the handoff waits, including calls from a running `execute` cell. The wait is 2 minutes (it was 10 seconds). After that the workspace is blocked, but the call goes on and still returns its result; reconciling stops what is left, and the confirmation names it.
- **No project Python before trust**: in an untrusted workspace CodeMCP no longer starts a Python interpreter that lies in the project (`.venv`, `venv`, or a configured path). It looks again when you trust the workspace.
- **Edits cannot land in the wrong place**: an edit is applied only when the editor still holds the text it was planned on; otherwise the call answers `Conflict` and changes nothing. A closed file that mixes line endings answers `Conflict` once, because VS Code evens them out when it opens the file.
- **Unsaved text is found under every spelling of a path**: names with `( ) ' ! *`, and another letter case on Windows and macOS, no longer hide the open document.
- **Downloaded grammars work in `ast_search`, `ast_rewrite` and the outline**. A glob skips a file that cannot be parsed and counts it in `skippedFiles`.
- **Tunnels come back after the gateway is replaced** (restart, crash, or closing the window that owned it). A Quick Tunnel returns with a new address and token.
- **Edited Access rules take effect at once**: a change of allowed callers, audience, team domain or allowed origins is sent to a running Named Tunnel.
- **Embedded shell, deleting and overwriting commands**: on Windows `rm -rf ./`, `../` and `dir/..` are refused. `find` with `-delete` and `-prune` stops unless `-depth` is given, as in GNU find. An empty operand, such as an unset variable in `find "$DIR" -delete`, names nothing instead of the working directory. `ln -f` keeps the target when the source is missing. `cat` refuses an input that is also its output instead of filling the disk.
- **Embedded shell, wrong results**: output of `>(...)` is complete in pipelines, subshells and nested scripts. `$_` holds the last argument of the previous command. `sed` writes the text of `c` for ranges that end at a line, `+N` or `~N`.
- **Installing Camoufox, Bun or Python on Windows no longer fails at the last step** with "the installation failed unexpectedly" when a page or another window reads the install state at that moment. A state file that cannot be read for a moment is no longer set aside as damaged.
- The Visual Studio Marketplace page no longer shows the header image markup as text.

#### Files and search

- `read_file`, searches and edits no longer use old editor text after a command changed a file on disk: reads take the new text, and an edit waits briefly for the editor or is refused.
- A file with a byte order mark has the same revision open and closed, and `edit_file` accepts the revision `read_file` returned.
- Edits that insert several lines into a CRLF file are reported as verified and count as the caller's own in commit drafts.
- Lines changed by format on save are no longer counted as the caller's own in commit drafts, and the reported revision is the one of the saved text.
- The built-in outline lists declarations inside include guards, `extern "C"` blocks, C++ and TypeScript namespaces and Rust modules, and C function prototypes.

#### Git and reviews

- Committing selected hunks could put a change into another, similar block of the file. Hunks now always go to the line their diff names.
- Equal hunks of one file split over several commits of a plan went to the wrong place or stopped the plan half way.
- Committing by hunk lost carriage returns, failed for CRLF files and damaged text that is not UTF-8. Content is now committed byte for byte.
- A changed file with a space or an unusual name no longer makes `git_hunks` and `git_draft` fail; names the tools cannot take are listed as not selectable.
- The Git settings `diff.noprefix`, `diff.mnemonicPrefix` and other diff settings no longer break hunks and commit plans.
- Commit, draft and review tools work in repositories with a very large index.
- `includeStaged` no longer leaves an older staged version behind that would undo the new commit; a hunk selection where that cannot be avoided is refused with `prestaged-differs`.
- Hooks that call `git diff` no longer fail when CodeMCP makes the commit.
- Reviews of files with CRLF line endings no longer mark every finding stale and answer `clean`.
- Reviews no longer fail on, or skip, files with spaces, quotes or non-ASCII letters in their names, also when `diff.noprefix` or `diff.mnemonicPrefix` is set. Experiments accept patches of such files, and drafts recognise your lines in files with non-ASCII names.
- Reviews of a commit, a branch or the staged changes are judged by what they contain, not by the file open in the editor, and merge commits are reviewed too.
- `git_commit_plan` and `git_commit_apply` refuse files with unsaved changes in the editor instead of committing the older text on disk.
- Drafts and `changes_list` recognise edits in a workspace folder that lies inside another open one.
- Preparing the isolated copy of an experiment no longer freezes the editor window, and stops when the call is cancelled.
- The isolated copy of an experiment uses the line-ending settings of the machine's Git configuration.

#### Commands and output

- Persistent shell sessions keep changes to `PATH` and other exported variables between calls (for example after activating a virtual environment).
- `run_command` tells the caller when processes may still run after a timeout: the result has `termination` with the outcome and the number of survivors, and the text says it.
- On Windows, programs left running by a shell that had already ended are found and stopped after a timeout or cancellation. If something still holds the command's output, the stop is reported as unverified, not as done.
- On Windows, stopping a command, kernel or shell session no longer risks ending an unrelated program that got the same process id.
- Closing or reloading the window waits a few seconds until running commands, processes and kernels have stopped.
- Secrets are masked in very long output lines, in values with spaces or line breaks, and in private keys that follow a name such as `secret:`, wherever the output is split.
- A printed prompt such as "Enter token" is shown at once instead of being held until more output arrives. A line is held only when `:` or `=` follows the word.
- A cancelled or failed `run_command` no longer uses up the space for stored outputs.
- A window that stays open for more than a day can still store long outputs.
- Execution logs work on Windows in every display language.
- Condensed output of a failed command keeps the lines that say why it failed, and is never empty. Long output keeps its end as well as its start, so `make`, `just`, `turbo`, `ansible`, `gcc` and `terraform` show their final error.
- A failed `brew`, `composer` or `rails db:migrate` run is no longer condensed to an "ok" message.
- Condensed output keeps the errors of a nested `make`, the journal in `systemctl status`, the notes and labels of a failed `rustc`, and the plan after a long `terraform` or `tofu` refresh.
- Condensed `iptables`, `ansible` and `helm repo update` output keeps the chain, host or repository its lines belong to.
- Condensed output of a failed run keeps its cause: Gradle script, dependency and compile errors, pytest internal errors, usage errors and missed coverage limits, rspec files that fail to load, Go diffs and linker errors, and the names of `cargo nextest` tests that time out or crash.
- A failed `cargo build`, `check`, `clippy`, `doc`, `run` or `install` keeps its errors when many warnings surround them.
- `cargo bench` keeps its measurements, `cargo test -- --nocapture` keeps what the tests print, and `cargo run` returns the program's output complete and in order.
- Failed JavaScript tests keep the whole assertion diff, and failures of `node --test` keep the test name.
- The approval prompt for a breakpoint shows its condition and log message.
- `debug_launch` no longer fails after 20 seconds while a `preLaunchTask` is running. A session that starts after the call's deadline belongs to the client that launched it, and is stopped if the call was cancelled or the workspace changed; launching the same name again meanwhile is refused.
- `debug_launch` no longer takes over a debug session you start at the same moment, and it owns every session of a compound.
- A debug session is no longer reported as stopped after continuing or stepping when its debug adapter sends no `continued` event.

#### Embedded shell

- `ln -f`, `ln -i` and `ln -sfn` keep the existing file or link when the new link cannot be made.
- On Windows: `mv dir target/` no longer replaces a file named `target/dir`; it fails, as on other systems.
- `mv Foo.txt foo.txt` and `mv Src src` work on file systems that ignore case.
- `cp -a` and `cp -d` report links they could not copy and exit with 1 instead of leaving them out silently.
- On Windows: `cp -a` can copy over an existing link to a directory.
- `rm --one-file-system` leaves other file systems mounted below the directory alone. It was accepted and ignored.
- `touch -d '2020-01-02 03:04:05'` uses the local time zone, and `touch -d` honours an offset after a time without seconds.
- `date +%3N` prints three digits, so `date +%s%3N` is the time in milliseconds.
- On Windows: symbolic links to a relative target in another directory, such as `ln -s ../lib sub/lib`, can be followed.
- On Windows: `xargs`, `find -exec ... +` and `fd -X` no longer build command lines that Windows refuses, so no files are left out.
- Cancelling a command, or its timeout, also ends detached processes and programs that ignore the request to stop. When that cannot be verified, the result says so instead of reporting that everything ended.
- On Windows: scripts started by path (`./tool`) run with the interpreter their `#!` line names instead of always as bash. A missing interpreter is an error (126) and nothing runs.
- On Windows: `PATH="dir:$PATH"` and `PATH="$PATH:dir"` work, also with `/c/...` entries, and programs receive a valid Windows `PATH`.
- On Windows: `cd`, `pushd` and `CDPATH` accept `/tmp`, `/usr/bin` and other Git for Windows directories.
- On Windows: native programs read a process substitution without output as an empty file.
- On Windows: `grep`, `cat`, `cmp`, `comm` and other bundled utilities accept `/dev/null` as an operand.
- Waiting for the same job again (`wait -n` then `wait PID`, or `wait PID` twice) returns its exit status instead of 127.
- Zsh scripts: `zstyle`, `zformat`, `zparseopts` and `zregexparse` work; `mkdir`, `rm`, `rmdir`, `mv`, `ln`, `chmod` and `stat` run without such programs on `PATH`; `command -v`, `whence` and `which` find the bundled utilities; `TRAPEXIT`, `TRAPTERM` and other trap functions run in nested shells and subshells and catch signals.
- `rg`, `fd`, `find` and `grep -r` no longer skip network mounts below the start directory (Linux, macOS), nor cloud-synced or deduplicated files (Windows).
- `grep` with a back-reference, such as `grep '\(.\)\1'` or `grep -E '(.)\1'`, matches as GNU grep does instead of finding nothing or failing.
- `grep -r` prints `/` in file names on Windows, so `grep -rl x src | xargs ...` works.
- `grep -r x` without a file searches the working directory even with `--exclude-dir='.*'` and prints names without `./`; `--exclude-dir=node_modules/` leaves the directory out.
- `find -daystart -mtime` and `-mmin` select the days and minutes GNU find selects; before, `-mtime 0` and `-mtime -1` also matched yesterday's files.
- `sed`: `\<` and `\>` match at the edges of a word also when the pattern has no other special character. Before, they matched `<` and `>`.
- `sed`: a range that starts at a line number (`2,5p`) also starts when an earlier command took that line, and `first~step` no longer depends on it.
- `sed` and `grep -o`: of several alternatives the longest match is taken (`s/foo|foobar/X/`), as in GNU tools and `awk`.
- Embedded shell, `sort -n`: lines with a leading `+` no longer give an order that depends on the input or stop the shell, and `-k` keys count also when the whole line is a number (`sort -n -t. -k2` on `3.10` and `3.9`).
- `awk`: `print c ? "a" : "b" > file` writes the file, and `x && "cmd" | getline` runs `cmd`.
- `jq`: `reduce` and `foreach` continue with `null` after an update without output and with the last of several, as jq does.
- `jq`: `strptime` with `%z` or `%Z` no longer shifts the time by the time zone of the machine, and `TZ` and `HOME` set in the shell apply to local times and `~/.jq`.
- `$(< file)` returns the file when its name comes from a command or process substitution, instead of nothing.
- `${x@P}`, `${!x}` and name references whose value holds a command substitution no longer end the shell.
- Extglob patterns such as `+([0-9])` match values of any length instead of ending the shell after a few thousand characters. A pattern with too many nested groups is reported as an error.
- Replacing a character class, as in `${x//[^a-z]/_}`, is fast on large values.
- Cancelling a command or its timeout also ends a running pattern match or pathname expansion.
- `((a[2]=1))`, `((count[n]++))` and `let` on an unset array no longer add an empty element 0.
- `**` and `*/` are fast in directories with many entries.
- Libraries that define hundreds of functions inside `{ }` or `if` load and run as fast as when they define them at the top level.
- `${x:offset:length}`, `${x^}`, `${x^^}`, `${x,,}` and `${x@U}` keep bytes that are not valid UTF-8.

#### `execute` and runtimes

- `execute`: a first cell now waits for a runtime that has to be downloaded, and a stopped cell no longer cancels the download.
- `execute_interrupt` and `execute_reset` also stop a cell whose kernel is still starting or that waits for a place to run.
- `execute_status` with `waitMs` up to 30000 reports `running` for a long job instead of ending in `DeadlineExceeded`.
- A second window no longer removes the working files of a window that has been open for more than a day.
- Python on Linux and macOS: child processes started with fork can print and log without ending the kernel.
- Very long log messages, errors and deeply nested log data no longer end the kernel and lose its variables.
- `pool.join()` works for pools with more than 64 jobs.
- `%pip list`, `show`, `freeze` and `check` show their output, and package installs are shown in the notes of the result.
- `execute`: processes left behind by a kernel that exits on its own are stopped, also on Windows, and the result says what became of them.
- Stopping a Python kernel no longer hangs when a busy machine does not finish ending its processes in time.
- Bun, Python and Camoufox: an installed version keeps working when GitHub answers a version check with 404, 403, a proxy's or sign-in page, or a prerelease.
- Opening or refreshing the Runtimes & Assets page no longer downloads Bun, which could restart a download right after it was cancelled.
- A cell that needs Bun or Python now installs it when it is missing, instead of being refused because it is not there yet.
- On Linux, downloads no longer block the extension host with a system inspection for every chunk.
- A lock or lease left behind by a crash no longer blocks installs or keeps old versions when its process id was reused or the machine's name changed.
- Reinstalling Camoufox while it is running on Windows is refused before the download starts, with a message that says what to close.
- `codemcp://git/commits/<sha>` includes the commit's header and message, as documented.
- A skill file cut at 256 KiB no longer ends in the middle of a character.

#### Approvals and calls

- Approvals for browser clicks and typing now name what they act on when the client uses a selector or coordinates, with the tab and the role and name the click expects. Mouse wheel and drag approvals show the coordinates and distances, and long selectors are shown whole.
- Allowing a non-recursive delete for the session no longer covers a recursive delete of the same path.
- Experiment patches close to 6000 characters, imports for 20 sites and other long approvals are now shown instead of being refused as if no window were open. A request that really is too large is refused before anyone is asked, and says so.
- A call that was waiting for approval no longer runs when the OAuth connection that made it was revoked before the answer.
- "Allow this exact command for the session" now compares the full SHA-256 of the arguments.
- Calls that the code of an `execute` cell started no longer run on after the cell ended or gave up on them.
- Cancelling an `execute` request takes down the approval prompts of its code; until now they could still be allowed and would run.
- The failure of an MCP server tool or workflow that was approved late is reported as a failure by `wait`, no longer as `done`.
- An approval prompt that closed because the workspace changed or time ran out is reported as such, not as a refusal by you or a missing approval window. When CodeMCP refuses a prompt by itself, the client is told so with the reason.
- Activity no longer keeps calls open that were given up while they waited, or whose end could not be stored in time.

#### Windows, gateway and connections

- **Restart Gateway** works from every window. In a window that did not start the gateway it used to drop that window's connection, and with it the active workspace; after a failed start or a version mismatch it did nothing. A restart that fails now says why.
- A window that was updated before the others connects by itself once the windows with the other version are reloaded or closed.
- A tool result that was cut in the middle of an emoji is returned instead of making the call wait until its deadline. `process_output` and `search_text` no longer split such characters.
- A folder with a percent sign in its name, such as `100% done`, can be activated, and `a%41` is no longer taken for `aA`.
- A window that stopped reading for a long time is disconnected, so that its workspace is released and it can connect again.
- Reconcile no longer reports success when nothing was reconciled.
- A Cloudflare tunnel that takes long to connect is shown as still connecting instead of refused, and the token you entered is kept. A Quick Tunnel that starts too late to show its token is stopped.
- **Stop eligible & Deactivate** and stopping one operation no longer report a failure while the gateway is still waiting for the work to end. Several slow operations are stopped at the same time.
- Exporting and importing a memory store larger than 1 MiB works.
- Turning off the local endpoint, removing or changing a tunnel, or revoking a token now also ends "Allow for session" approvals, waiting calls and subagents of that connection. The next client no longer inherits them. Reconnecting the same tunnel ends nothing.
- Requests through a Cloudflare Access tunnel are no longer refused when several arrive while the signing keys are being fetched, or after a request was abandoned during the fetch.
- **Reconnect** of the Named Tunnel now connects again although no setting changed, and says why when it is refused.
- The OpenAI tunnel keeps showing what is missing (tunnel ID or API key) instead of "Connecting", and Test Connection reports it at once.
- In code mode an OAuth client approved for reading can call the reading tools through `execute`, and a call that needs another permission asks for exactly that permission.
- A Named Tunnel that Cloudflare refused, or that was stopped for a while, no longer revokes every authorized client.
- OAuth published through a Quick Tunnel comes back by itself after the tunnel gave up (sleep, VPN change, lost network), and is no longer shown as Ready meanwhile.
- OAuth can be turned on from the Sign-in tab after its address changed; when clients would lose access you are told how many and asked first.
- Handing the OAuth address back to CodeMCP asks before every client loses access, and a Quick Tunnel address can no longer be saved as your own URL.
- A revocation that cannot be saved is reported instead of being called done, and cuts the client off all the same.
- A client beyond the newest 100 authorizations can be revoked on its own.
- OAuth through a Named or Quick Tunnel starts even when another program has taken its saved local port.

#### MCP servers and capabilities

- Renewing the sign-in of an MCP server no longer closes and reopens its connection. Calls that were running and approvals that were waiting go on.
- A refused access token is renewed by itself when that is possible, also when the gateway starts. One call fails; you no longer have to authorize the server again.
- Tool changes of an HTTP MCP server are still noticed after its notification stream was cut several times. While the stream cannot be opened again, the server is shown as degraded.
- An HTTP MCP server that cannot be reached is no longer shown as ready, and it is found again when its address changed.
- Locking a server whose runner names the package as `--package=name@version`, `--from=name@version` or `--spec=name@version` no longer stops that server.
- Importing or editing an MCP server no longer copies passwords in database URLs or GitLab tokens into the definition.
- Connecting, refreshing or authorizing a slow MCP server no longer reports a failure after 10 seconds while it goes on, and the first sign-in is saved even when the answer comes late.

#### Subagent

- A subagent run no longer fails on a short rate limit when only one account or model can serve it: it waits until the provider allows another try, within the time of the run, and says that it waits. No tool call is repeated.
- A run that a provider ended says what the provider answered (status and message) and, for a rate limit, when to try again, instead of only "Error" or an invalid model.
- An answer that reaches the output limit of the model is continued once, with a higher limit when the model allows one. A second one in a row ends the run with `output_limit` instead of `no_completion`.
- A slow model endpoint may stay silent as long as its request timeout allows; it was cut off after two minutes.
- `subagent_wait` no longer fails when several runs report long results: a result that does not fit is marked `resultOmitted` and read with `subagent_get`.
- A long error message of a provider no longer makes the list of model endpoints unreadable and stops keys from being sent.

#### Browser

- A browser that was still starting when its call was stopped or timed out kept one of the places for open sessions until the gateway restarted, and left its temporary profile on disk. Both are given back at once, and the browser is ended.
- A large screenshot failed without returning anything. It is now sent as a JPEG that fits, or the call says what to do instead.
- Pages a website opens itself (links that open a new tab, pop-up windows) are now tabs of the session. They can be listed, used and closed, the click that opened one names it, and they count towards the limit of 10 tabs.
- `browser_import_local_storage` no longer writes the values to another site when the requested one redirects there. The call fails and nothing is written for that site.
- Recorded network requests and HAR files no longer keep the query of addresses in headers such as `location` and `referer`, where sign-in codes and signed links travel.
- `browser_extract` no longer turns `12.50` into 1250 or fails to read `10 EUR`.
- One connection the built-in destination filter could not accept no longer stops every page from loading until the gateway restarts.
- Browser page: **Restart session** is refused for private sessions before it asks anything, and the mode of a sign-in profile left by an earlier version can no longer be changed.
- The live view of a browser ends with a clear reason when the tab it shows is closed or crashes, or when its browser dies, instead of showing the last picture for as long as the session lives.
- `browser_press` with `Enter` sends a real Enter key press, so forms, menus and chat boxes react to it.
- When control of a browser ends, the keys and mouse buttons still held are released in the page, so the agent's next keys no longer arrive with Shift. A drag that leaves the picture and a switch to another window no longer leave a button or a key pressed.
- `browser_drag` and drags in the live view report the pressed button on every move, so sliders, canvases and HTML drag and drop work.
- A page that is busy for some seconds no longer ends the live view with "pictures were not received in time", and closing the view no longer waits for the page.
- The live view no longer stays empty for 20 seconds when the first picture is ready very early.

#### Telegram

- After a quiet week the bot could ignore every message and button for good, because Telegram had started a new numbering of updates. It now follows the new numbering, and no longer polls without a pause when an answer brings nothing new.
- A large backlog of messages, which anyone who knows the bot's name could cause, no longer blocks commands, approvals and pairing. The bot works it off in smaller batches.
- Deleting a message that refreshes itself ends the live view. The bot no longer sends a new message every few seconds instead, also not after the token of another bot was set.
- Opening or reloading a second VS Code window no longer restarts the bot, hides the pairing code or loses queued notices.
- A batched message lists each event on one line and says how many more there were, instead of silently dropping the rest.
- An approval request that Telegram held back for sending too fast is sent again after the requested wait. If it cannot be sent, the chat at least gets the notice that an approval is waiting.
- A slow action or a chat Telegram does not answer for no longer delays other chats and approval buttons.
- The Telegram page no longer promises to verify or disconnect a provider, which was removed.

#### Activity, plans and memory

- Exporting more than about 1 MiB of call history no longer ends in a timeout.
- The call history masks whole `Authorization`, `Proxy-Authorization`, `Cookie` and `Set-Cookie` headers: Basic, Digest and other schemes, and every cookie and attribute, not only the first word.
- Secrets inside results that are JSON written as text (such as those of `ast_search`), and tokens right after an escaped line break, are masked in the call history.
- **Load older calls** reaches the oldest call of a history longer than 5,000 calls.
- The review page of a work plan no longer says that nothing was approved before when only the ledger changed since the approval.
- A `plan_patch` that would grow a plan past its size limit is refused before the text is built, instead of exhausting the memory of the extension host.
- Purging plans makes room again in a plan database that reached its size limit.
- A gateway or editor answer too large to send is reported as an error at once instead of a timeout.

#### Control Center

- Control Center pages show the answer of a slow workspace host or gateway instead of waiting forever, ask it one question at a time, and replace old facts with an error when it stops answering. One source that hangs no longer holds back the rest of the page.
- Opening a server or a definition from another Capabilities section loads its tools, prompts, resources and skills at once.
- **Open operations** in the details tab of a tool call opens the Operations page.
- Searching in Settings no longer discards unsaved edits. Fields with unsaved edits stay listed next to the search results.
- Switches that are on, and progress bars, are visible in the Dark High Contrast theme; in both high contrast themes a switch that is on now looks different from one that is off.
- Account names on the Telegram Activity section and the Subagent row under Tools & Data > Capabilities are kept up to date while they are shown, and the sidebar's Browser row no longer shows an old state left by another page.

#### Documentation

- The security guide now says which permission modes run browser scripts, cookie and storage transfers, uploads and emulation without asking. It said they ask on every call.
- The security and configuration guides now name all three programs CodeMCP downloads (Bun, Camoufox and, when needed, Python), where each comes from and how it is checked.
- The recovery steps no longer tell you to delete the whole state directory. They name the files to move away and list what deleting the directory would remove, such as tokens, OAuth clients and browser sign-ins.
- The Activity guide now says that the call history of a remote window is stored on the remote machine.

#### Packages

- The Windows package no longer needs the Visual C++ Redistributable; without it the gateway could not start.
- On VS Code 1.82, adding or editing an HTTP MCP server and authorizing a server with OAuth work again.
- The published SBOM now lists the npm packages bundled into the extension's pages, not only the Rust crates.
- A subagent task reports how long it can really be looked at, and the runs that ended longest ago are dropped first.
- A denied path pattern saved by an earlier version leaves subagents off until you remove it, instead of failing every run.
- A failed or cancelled update no longer shows a working Camoufox, Bun or Python as failed. It stays Ready, the Runtimes & Assets page says why the update did not finish, and Retry tries again.
- Starting an install or a cell right after cancelling a download no longer fails with "cancelled".
- On x64 machines without AVX2, CodeMCP no longer downloads the Bun build that cannot run there at every update check.
- Switching Bun from a pinned version to latest installs the newest release at once instead of after the next update check.
- The downloaded Python is no longer replaced by an older one when its publisher's latest release moves back.
- A full disk or a blocked file write during an install is reported as a storage problem instead of a dangerous archive.
- The Runtimes & Assets page states the real size of Camoufox: about 1.3 GB to download and 2.6 GB on disk.
- Browser tools: `browser_close` answers `closed: false` for a session that does not exist or is not yours.
- Browser tools: an engine timeout is reported as a timeout, or as uncertain when the action may have happened.
- Browser tools: parallel opens no longer exceed the limit of 2 sessions per caller.
- Browser tools: a failed or abandoned localStorage import no longer changes the active tab, and it gets time for every origin.
- Browser tools: expired cookies are no longer imported as session cookies.
- Browser tools: HAR exports carry real ISO 8601 start times.
- Browser tools: a failed `browser_init_script` is no longer registered by the next one.
- Browser tools: password fields inside frames and shadow roots are no longer typed into with `browser_press`.
- Browser tools: `browser_select` picks the named option when several share a value.
- Browser tools: `browser_upload` with a selector attaches to the input it found, including a hidden one.
- Browser profiles: listing profiles no longer makes a concurrent open fail, and names of up to 120 characters in any script are accepted.
- Browser profiles: closed private sessions no longer leave lock files behind.
- Browser: the local-use NAT64 prefix `64:ff9b:1::/48` and Teredo addresses are refused as private destinations.
- The Command Palette no longer offers Close Browser Tab, which could not work from there.
- Output of native Windows programs in the console's code page (names and messages with accents, Cyrillic, Chinese, Japanese and so on) is readable with `shell: native`.
- A command that runs in PowerShell no longer loads your profile and returns the exit code of the program that failed instead of 1.
- Stopping a command on Linux no longer waits 8 seconds and reports survivors when the only thing left is a process that ended but was never reaped, as in containers without an init.
- A subagent run sees only the background processes and test runs it started itself; the client that started the run still sees them all.
- Background processes with much output in small pieces no longer slow the editor's extension host down.
- `test_run`, `test_status` and `test_failures` count every case of a large report and no longer miss failures behind the first 5000 cases; a note says when a report was cut.
- JUnit reports with a `>` in an attribute, or with tags in captured output, are read correctly.
- An execution log that reached its size limit stores nothing after the note that says so, and every stretch of output the disk could not take in time has its own note.
- A token budget keeps the beginning and the end of output that consists of very long lines.
- A `run_command` session is not started for a call that was cancelled while the old session was being reset.
- Fine-grained GitHub tokens, GitLab tokens, Google API keys and temporary AWS key ids are masked in command output.
- A command with several lines is shown without stair-stepped lines in its terminal.
- Stopping a Python cell while it prints faster than the editor reads no longer ends the kernel on Linux and macOS; the session keeps its variables.
- A job of a `workpool` in a JavaScript cell no longer runs twice when another job that became ready with it fails at once.
- Work that a stopped or finished JavaScript cell left behind can no longer call CodeMCP tools or install packages under the next cell of the session.
- Background `execute` calls sent together no longer exceed the limit of jobs per caller and per editor.
- Tools a cell defines at the same time are all listed, and the limit of 32 tools per kernel holds for them.
- A Bun kernel that is stopped while it resets leaves no process behind, and a call that was already cancelled no longer starts one.
- Many tool calls in a long session no longer make the memory of the extension grow slowly.
- On Windows, Python found through the `py` launcher is looked up again after it was installed, upgraded or removed, without reloading the window.
- `read_file` with a small `maxBytes`, or an offset inside a character, no longer repeats bytes or stops moving forward.
- Reading a large file at the largest page size, or previewing a rename or rewrite with many long diffs, no longer fails with `PayloadTooLarge`.
- `edit_file` refuses text that matches in two overlapping places instead of changing the first one.
- `rename_path` can change only the letter case of a name on Windows and macOS.
- `ast_rewrite` and `ast_search` skip a file whose name or location is not allowed instead of failing for the whole glob.
- A path rule of one workspace folder also applies when the same files are opened through a second folder that is a link into it.
- Paths are right when the workspace folder is the root of the file system.
- Recorded changes also list removed or moved binary files and directories, show a renamed file that still has unsaved text as unsaved, and mark a written file as verified only when it holds the text that was sent.
- A used idempotency key stays refused for at least 24 hours in a busy journal, and is refused before you are asked to approve.
- A call that never reached the editor window is recorded as not run instead of outcome unknown.
- Browser and other gateway actions that are stopped or time out after they may have acted are shown as outcome unknown, not as failed or cancelled.
- A call interrupted by a workspace handoff is no longer shown as refused when it had already started.
- After the gateway stops abruptly, browser, MCP server and subagent calls no longer block the workspace.
- A skill check whose client disconnected no longer stays listed as running.
- A failing MCP server or workflow tool is shown as failed in history and audit.
- Calls refused for a missing scope or wrong arguments are recorded in history and audit, and a flood of them is rate limited.
- Call ids no longer collide after a restart that reuses the process id.
- Browser settings sent by two windows at once no longer undo each other.
- Turning the Named Tunnel off stops it also while it is still being set up.
- Drafts, commit plans and test runs no longer store copies of untracked files in the repository's object database.
- `git_commit_apply` reports the commit that exists when the call is cancelled while a post-commit hook runs, and refreshes the index.
- Commit plans with hundreds of long paths work on Windows.
- `git_commit_plan` answers `no-head` and `git_hunks` lists the tracked files before the first commit, instead of a Git error.
- `git_draft` and `git_hunks` say how many files they left out (`filesOmitted`, `untrackedTotal`).
- A commit plan that names the same dependency twice is no longer refused as a cycle.
- A file with thousands of unclosed conflict markers no longer freezes the window.
- `review_import` refuses a malformed SARIF report with a clear message and adds none of its findings.
- The isolated copy of an experiment is removed later when a program still used it, and copies left by a crashed window are removed at the next start.
- `edit_lines` refuses an old anchor when lines moved and another copy of the same text now stands there, instead of changing that copy.
- On macOS, a path rule with accented letters also applies to files whose names are stored in the decomposed form.
- `search` finds tools whether you write the singular or the plural: "find file" now returns `list_files`.
- `search` with `detail: "schema"` could send megabytes when connected MCP servers have large schemas. One answer now carries at most 64 KiB of schemas and says how many it left out.
- A refused tool argument is named by its place in the call, and its value is not repeated in the error.
- `debug_evaluate` has its correct title, "Evaluate in debuggee".
- Tools that write or run say that `rootId` is required when several folders are open, instead of promising folder 0.
- The Control Center no longer asks you to refresh a client whose Cloudflare tunnel or OAuth access is off, and shows a readable name for Cloudflare clients.
- Listing tools again no longer writes the client record file when nothing changed.
- Condensed output of a successful `git commit`, `git pull` or `git push` keeps warnings, hook messages and autostash conflicts.
- `git log --stat` (and `--numstat`, `--name-only`, `--name-status`, `--shortstat`) keeps the changed files.
- The output of `prettier` without `--check`, `--write` or `--list-different`, of `rails runner`, of `docker compose exec` and `run`, and of `stat` is no longer replaced or shortened as progress.
- `curl` and `wget` output loses lines only after a progress header, so bodies that contain percent signs or time placeholders stay whole.
- `ssh -v` keeps its debug lines, a session closed by the remote host says so, `apt` names an unavailable package and `oxlint` keeps its totals.
- Condensing eslint and other diagnostics works on Windows paths.
- Long `dotnet` diagnostics keep their message.
- `terraform plan` output keeps its end, where the plan summary is.
- An account whose label ends in `.destination` no longer shares stored data with another account's key.
- Saving a model profile no longer turns what the provider reports into your own settings, and keeps models you added by hand.
- Changing one key no longer resets the cooldown and request limit of the other accounts of the profile.
- Tool calls work with servers that repeat the call id and name in every chunk.
- Encrypted reasoning is no longer sent to another account than the one that produced it.
- A valid OAuth access token is no longer refused when recording its last use fails; a token that cannot be looked up is answered with a 503 instead of "invalid token".
- Authorized OAuth clients can be listed, revoked and deleted while OAuth is off.
- The sign-in preview follows a stored preference for the Quick Tunnel.
- Turning on OAuth picks another local port when the one it chose was taken in the meantime.
- The `Bearer` scheme is accepted in any letter case on the local, Quick and Named routes.
- Cloudflare tunnel status and stop answer while a Quick Tunnel is starting, and a stop during a start now wins.
- Stopping a tunnel no longer waits for the Cloudflare Edge lookup.
- With all eight OpenAI tunnel call slots busy, cancellations are still received and the status shows the waiting calls.
- A result the OpenAI service refuses is replaced by a short error instead of leaving the caller waiting.
- A reconnected OpenAI tunnel does not run a redelivered request again.
- The OAuth, local HTTP and security guides describe the offered scopes and the `Origin` rule as they are.
- Setting the version in a Windows checkout with CRLF line endings now updates `Cargo.lock` too.
- Plan edits that the editor restored after a window reload can be saved: compare them with the latest revision, then choose to save them on top of it.
- Saving an archived plan, or a plan that reached its revision limit, says so instead of claiming that the plan changed. Archived plans are no longer offered for editing.
- The plan preview keeps underscores in names such as `my_file_name.ts`, reads code fences such as ```` ```ts title=x ````, and no longer stalls on very long lines.
- Deleting the client of an OAuth connector is confirmed with a danger button.
- The approval of `experiment_prepare` names the isolated copy, the chosen folder and the shell that runs the command.
- Approvals of `edit_file`, `rename_path` and `delete_path` warn about locations that can make code run later, as `write_file` and `edit_lines` do, also when the folder itself (`.husky`, `.vscode`) is the target.
- Approvals of `memory_save` and `learn` show the kind, the tags, the session and the context.
- `plan_list` with status `archived` lists the archived plans.
- The ledger schema says that assumptions and sources need a `tag`, and that a decision with source `user` can only be sent back unchanged.
- The implement prompt names the title that was approved, not a later one, and plan titles must be one line.
- The history of a plan stays limited when it is archived, restored, submitted or withdrawn many times.
- When a session in Plan Mode makes its first call in another workspace, the result says that Plan Mode does not apply there.
- Regular expression matches of `search_text` state the column in the editor's units also after an emoji, so the position works in `go_to_definition`, `hover` and `find_references`.
- `get_diagnostics` and `problem_trace` find a file whose path is written in another letter case on Windows and macOS.
- `project_context` no longer keeps old content when a file changes while the context is being put together.
- Cancelling one of two calls that install the same grammar no longer fails the other one, and the cancelled one returns at once.
- The outline of a file with very long lines is cut to a readable length instead of filling the whole answer.
- `review_import` places absolute file URIs of a SARIF report in the reviewed folder, decodes `%20` and the like, and drops files outside the folder also on Linux and macOS.
- Importing or adopting memories that do not fit into the store adds nothing, so repeating it no longer creates duplicates. The confirmation of Adopt says that verified memories become unverified.
- Memory search finds words with accents however their accents are encoded, for example text copied from a macOS file name.
- Memory refuses credentials in tags too, and knows all GitHub and Slack token kinds that are masked in command output.
- `learn` says that memories of scope `user` stay in this workspace's memory.
- Messages and logs mask whole paths below your home, workspace and extension folders also when a folder name contains spaces, and files in the root of a drive.
- A tool call or result that is nested too deeply is answered with an error instead of no answer.
- Embedded shell: very long generated scripts no longer end the shell when thousands of commands or `&&` parts stand in one `$(...)`, one background group or one function printed with `declare -f`. Deeply nested zsh input is a syntax error instead of ending the shell.
- Embedded shell: the `EXIT` trap no longer runs after a successful `exec`; `wait $!` right after `exec > >(...)` waits for that process; `SECONDS` can be assigned, and a nested shell starts its own `SECONDS` and no longer sees the zsh aliases, named directories and disabled words of its parent.
- Embedded shell: redirections to a very large descriptor number fail with `Bad file descriptor` instead of taking gigabytes of memory; `{var}>file` without a command no longer keeps the file open.
- Embedded shell: `alias name=$value` keeps a value with spaces; an alias may end in `<` or `>` before `(`; `unset` of a prefix assignment in a function shows the global variable again; `${x:1:9223372036854775807}` returns the rest; adjacent unquoted expansions no longer make an extra empty field; `set -x` shows the `!` of a negated test with a command substitution.
- Embedded shell: removing the elements of large arrays one by one, and building many large arrays in a loop, no longer gets slower and larger with their size.
- `find . -delete` in the bundled shell deletes what is in the current directory and keeps the directory itself.
- `rm link` removes a junction or a symbolic link to a directory on Windows. `rm -f` reports a file it cannot look at instead of passing over it.
- `mv -n` keeps a symbolic link that points to nothing. A failed move to another drive names its cause (a full disk, a bad name) instead of `Permission denied`.
- `ln -b` follows `VERSION_CONTROL`, and `cp --parents` takes an absolute path on Windows.
- `find` and `xargs` pass on file names that are not UTF-8 unchanged on Linux and macOS, and report them on Windows.
- Impossible dates, an empty `TIME_STYLE`, very large field widths, accented names in formats and slow `-regex` patterns no longer end the whole command run.
- `find -printf` prints `?` for a value Windows does not have and goes on with the line; `%m` shows the setuid, setgid and sticky bits.
- `ls` lists directories with tens of thousands of files in columns without delay, and `ls -LR` lists a directory below each link to it.
- `fd --strip-cwd-prefix PATTERN`, `fd --hyperlink PATTERN` and `stat -t` with a `%` in the file name work. The default output of `stat` labels the size `Size:`.
- Cancelling a command in a shell session right after it was sent now stops it. The cancel was lost before.
- On Windows, the end of a command's output is no longer dropped when CodeMCP is slow to read it.
- On Windows, text from console programs such as `cmd /c dir` keeps its accented letters, in single commands and in sessions.
- `rg`, `fd` and `grep -r` no longer miss files in very wide folders on Linux and macOS when the limit on open files is low.
- A single command that calls `python` on Linux or macOS no longer starts a second Python that is never used.
- On Linux and macOS, a `python -c` command in a session no longer shows a syntax warning twice with Python 3.13 or later.
- A damaged or hostile line in a repository's `.gitignore` can no longer end the embedded shell during a search.
- `rg -P` and `grep -P` match repeated groups in very long lines, such as minified code.
- `tail --pid=$!` waits for a background job of the script instead of ending at once.
- On Windows, `env`, `xargs` and `find -exec` run `tool.cmd` and `tool.bat` when the script says `tool`.
- Deeply nested shell scripts end with an error instead of ending the shell.
- `rg`: multi-line matches get a prefix on every line; `--column` is left out of lines without a match; `--max-columns` uses ripgrep's wording and counts; `-l -I` prints names; `--vimgrep -I` prints none; `-v -o` prints the selected lines; `--files-without-match` succeeds when it found such a file; `-q --files` prints nothing.
- `rg -o` prints a record for an empty match, as ripgrep does.
- A `sed` script that loops without reading a line stops when the command times out or is cancelled, and the file edited with `-i` stays as it was.
- `sed` accepts `first~step` as one address: in `0~4,+1d`, `2~3,/x/p` and with commands that take one address (`1~2q`).
- `sed` no longer crashes on `\uD800`, `\UFFFFFFFF` or a `\c` at the end of the script, and reads `\10` with `-E` as `\1` followed by `0`.
- `sed` with several files runs `0r` once, starts `R` files again for each file under `-s` and `-i`, and finds the last line (`$`) before empty files.
- `sort --files0-from` with a name that is not UTF-8 and a failed write of a temporary file report an error instead of crashing.
- `sort -S 10%` works on Windows and macOS.
- `awk` runs programs with thousands of nested parentheses, joined strings or `else if` branches; deeper ones are refused with a message instead of crashing.
- `awk` with a regular expression in `RS` reads long records in proportion to their length.
- `awk` accepts `/` in a bracket expression (`/[/]/`), joins a string continued with a backslash at the end of the line, reads words such as `-info` and `+nancy` as 0, and prints large whole numbers in full.
- `paste -s` starts its delimiter list again for each file.
- A value that starts with `=` and is attached to a short option keeps it: `paste -d=`, `cut -sd=`, `nl -s=`, `tac -s=`, `xargs -I=`.
- `uniq -cf1`, `-cw5` and `-ds2` are accepted.
- `comm` reports unsorted input only when a line without a pair came first, and checks standard input the same way.
- `tac -r` takes time in proportion to the input when the separator is rare or missing, and can be cancelled.
- `grep -E` accepts a pattern that starts with a repetition (`*b`, `a|*b`, `^*a`), as GNU grep does.
- `grep` matches bytes of a pattern that are not UTF-8. On Windows such a pattern has to come from a file (`-f`).
- `cmd | tail -f` prints the end of its input and exits 0; `tail -f < file` follows the file.
- `tail` goes on with the next file after one it cannot open.
- `tail -c N` prints the whole file when N is 2^63 or more.
- `tail` on a pipe no longer needs 8 KiB of memory for every small write.
- `jq` deletes paths below many elements (`del(.[].x)`) in proportion to their number.
- `jq` tries the next `?//` pattern when the error comes from a recursive call.
- Embedded shell: `printf '%.70000f'` and other very large precisions, widths, array subscripts, nested patterns and
  nested quotes in history text no longer end the run; they work or fail with a message.
- Embedded shell: numbers past 64 bits in `test`, `shift` and `read -n` are reported instead of compared wrongly.
- Embedded shell: `declare -p name=value` no longer assigns, `export -p NAME` exports, `declare -l`, `-u` and `-c`
  replace each other, `readonly RANDOM` is respected, `set -a` leaves arrays unexported and `declare -c` keeps bytes
  that are not UTF-8.
- Embedded shell: a loop that shifts away a long argument list no longer slows down with the length of the list.
- Embedded shell, zsh: the `rm`, `chmod` and `chown` of `zsh/files` take linear time on large trees, and `rm -rf` also
  removes directory links and junctions on Windows without touching their targets.
- Embedded shell, zsh: `unset 'functions[f]'`, `'aliases[a]'` and `'options[o]'` take effect, a range past the end of an
  array gives at most one empty element, and a unique tied array keeps duplicates out of its scalar.
- The Telegram page stays readable when the gateway reports an error it did not know before, such as a refused request, and one account with an unusual language code no longer hides the list of accounts or pairing requests.
- The Telegram page says why its private storage cannot be used, and a storage that was locked when the gateway started opens again by itself.
- A Telegram notification whose answer was lost is no longer sent twice, and one that could not be sent because no connection was made is tried again.
- An error page of a proxy no longer stops the Telegram bot as if its token had been rejected.
- A token replaced while the old one was still being checked is no longer overruled by the old one, and a rejected token stays reported as rejected after Telegram is switched off and on.
- The Telegram status no longer flickers every ten seconds while a webhook is set or Telegram cannot be reached; attempts become less frequent.
- Commands and code of 3 to 5 thousand characters can be allowed from Telegram when the chat shows them completely.
- Releasing the workspace from Telegram names it, and is refused when another workspace became active before you confirmed.
- A switched-off Telegram account gets no answer to a pairing code either.
- The Telegram bot shows states, errors and refusals in its own language, and its browser screen no longer shows question marks.
- The gateway no longer samples its state for Telegram while the bot is off.
- A locked database, a full disk or an I/O error at start no longer moves your call history aside as damaged.
- Databases set aside as damaged now expire with the retention period and are deleted by Clear history for all workspaces.
- Calls that name a credential file, and calls recorded with metadata only, keep only the error code.
- Searching the history by an OAuth client or token name finds its calls, and the name stays on rows that update live.
- Changing the filter or paging while the display is paused no longer mixes in other calls.
- The Activity page shows lost events and the end of debug capture without being reopened, and stops following command output while hidden.
- Payloads waiting to be written are bounded, the size limit is applied as large payloads arrive, and lost events are counted in full.
- A build without telemetry addresses no longer offers telemetry or sending a report.
- A long support report description in accented or non-Latin text is shortened to fit instead of being refused.
- Agreeing to telemetry at the first question now counts that first install.
- The preview of a tool profile says that its effect cannot be determined when a default profile in `capabilities.json` narrows the tools as well.
- A window that is not the active one no longer reports a good credential of an MCP server as a problem. It sends the credential once it becomes the active window.
- Server definitions, imports, lockfiles and bundles can be created on drives without hard links, such as exFAT and FAT32.
- A capability bundle may contain `$schema`, and the reason a bundle was refused is shown in the language of the editor.
- The gateway and profile forms use the gateway's limits, 64 characters for a name and 512 bytes for an address, and mark a field that is over them.
- A saved gateway or address that only starts like a key, such as `sk-telecom-gateway`, can be used for a profile.
- "Keep mine" no longer accepts a comparison that was replaced just before the click.
- A form says when a change is too large to be kept, and saves nothing until it is shortened.
- The MCP server form refuses header and variable names that the gateway refuses, such as `Host` or `MY-VAR`.
- The Named Tunnel form stays editable when a stored list holds entries that are unknown, repeated, too long or too many. It says that they are left out.
- Screen readers no longer treat the whole browser viewer as still loading.
- A tunnel that is on but has stopped is shown as Stopped with Reconnect, no longer as Connecting.
- A revoked or expired OAuth client of another workspace is shown as Revoked or Expired, no longer as denied.
- The OAuth diagnostics name the state in the language of the editor.
- The Browser page no longer stays on "Checking" in a window without a folder: profiles and sessions are shown there.
- Opening a Control Center page asks for each fact once instead of twice.
- The status panel no longer says "Nothing waiting" before plans and Telegram were read, and Telegram Pairing shows that it is loading instead of an empty page.
- Times under a minute read correctly inside sentences, for example "Synced under 1 min ago" instead of "Synced just now ago".
- Filter counts on the Operations page match the rows of the open tab.
- Skills of the same name in two folders are listed apart, with their folder, on Capabilities as well.
- Edit evidence, approval decisions, skill scopes, the OpenAI tunnel state and unreadable answers follow the interface language.
- A settings form no longer stays locked on "Saving" after a number that is too large: the field says which range it takes, and any other save that cannot be read is answered.
- Save changes is off, with the reason, when the only edit is in a setting that is hidden at the moment.
- Find a page closes when you open the page already shown, and choosing a page moves the keyboard focus to its title.
- Folded sections, and long payloads shown in full, no longer open by themselves when another section appears before them.
- A search typed just before leaving a page is no longer applied to the next page.
- Selecting an older Control Center tab after a window reload no longer changes the section of the one already open.
- The dialog that shows a client secret or token once says Copied only after the clipboard took it, and says so when it did not.
- Diffs colour removed lines that start with two dashes and added lines that start with two pluses.
- Approvals and payloads with a very long line of unpaired quotes no longer freeze the page.
- Five icons, among them the timer and the added person, are drawn with all their lines.
- Links in the activity panel and tabs that are not open are easier to read in light themes.
- `workbench.reduceMotion` now stops animations in the Control Center, the editors and the approval pages, not only in the sidebar.
- Screen readers hear the value of a progress bar, the choices of a table filter in the display language, and what a scrolling code region is.
- The Capabilities page shows the prompts and resources of servers that offer very many of them, instead of a timeout for every server.
- A broken `capabilities.json` still hides the tools that a default profile may hide when another file has more than a thousand mistakes.
- A workflow or custom tool with a very long name that several workspace folders define is offered for each folder.
- A workspace folder on a drive that does not answer no longer blocks the tools of every other server while it is looked up.
- Looking at the Capabilities page no longer creates directories for MCP servers that were not started.
- On Linux and macOS, ending the connection of an MCP server that already stopped no longer signals its old process group.
- Binary contents of resources that MCP servers return are left out of the call history, as images already were.
- Network records of a page no longer keep the values of headers such as `apikey`, `x-auth-key`, or ones naming a password, signature or session.
- A browser that stopped reading no longer makes calls and closing its session wait without end.
- Large screenshots and pages no longer slow other browser sessions down while their answer is read.
- Back, forward and reload report why a navigation was given up instead of waiting for the full time limit.
- A tab that navigates for a long time no longer grows memory without end.
- A browser that prints unreadable text while starting is no longer reported as not started, and one that closes its output no longer keeps a processor busy.
- A browser that could not be started no longer leaves file handles open.
- The live view no longer stays on "Connecting" after it was hidden or shown while opening, lists tabs opened while you watch, clears warnings that no longer apply, and says when another live view has control.
- Clicks in the live view land in the right place after the agent changed the page size.
- A hand-edited `"false"` in the settings file no longer turns a tunnel, the local endpoint or a download on.
- A window with too many folders, a very long name or a gateway that answered late connected only halfway. It now connects, says what is wrong in the status bar, tries again, and shortens the name.
- The status bar no longer says "active here" while the workspace host still stops the previous activation; every activation gets its own retries.
- A blocked workspace, or one being handed over, is shown even when the native module is unavailable.
- A gateway that accepts no connection from the window that started it is replaced instead of being tried forever.
- With the local endpoint on, each window started the gateway program every two seconds; it now asks once.
- When the gateway cannot start, the window says why: state folder, database, a database of a newer version, or the local connection.
- A window on WSL or SSH is shown with that name instead of `local`.
- Closing the window that started the gateway ends it within two seconds, refuses new work first and lets running calls finish briefly.
- Two folder changes in a row are applied in the order they were made.
- A window that does not read its answers is disconnected instead of waiting for answers that were dropped.
- A database damaged by a crash during the very first start repairs itself.

#### Control Center and pages

- A Subagent setting changed in another window, or a run that started meanwhile, no longer lets an earlier choice overwrite the settings or raise the permission ceiling. Nothing is saved and CodeMCP asks again.
- Turning Control off on the OAuth consent page restores your own selection instead of keeping the permissions it ticked.
- Searching Settings no longer hides unsaved changes: they stay in an "Editing" group with their own Save and Cancel.
- Error summaries in forms and form editors go away when the last field is corrected, and a refused save moves focus to the first invalid field.
- A setting with an unusable stored value says so, shows what CodeMCP uses instead and offers Reset; nothing is written until you press it.
- The sidebar keeps the workspace name and gives the reason when the gateway is unavailable. A database written by a newer CodeMCP stops the retries and asks you to update; the data is kept.
- Manage Memory no longer verifies, overwrites or deletes a memory that changed while its dialog was open, and Delete Local Data checks again for other windows after you confirm.
- Capabilities shows definition warnings under "Needs attention" and a failed reload instead of older data alone.

### Security

#### Git and reviews

- Read-only Git tools no longer run programs named by a submodule's filter settings, a signature program (`log.showSignature`) or the remote of a partial clone.

## 0.5.0 - 2026-12-27

### Added

- **Stable root ids** in `workspace_info` (`id`, `rootTopology`), shown by name in approval prompts and the Control Center.
- **Per-folder path policy**: `policy.paths.roots` confines a managed agent differently in each folder.
- **Project stores**: memory and plan tools accept `project` to use the store one folder has when opened alone.
- **Git resources per folder**: `codemcp://git/roots/{rootId}/diff`, `/status` and `/commits/{sha}`.
- **MCP servers in multi-root workspaces**: when several folders define the same server id, each folder's copy gets a suffix derived from its path, so reordering folders does not move an alias to another project.
- **Not yet tested for multi-root**: macOS, and real Remote-SSH and WSL windows.
- **Upstream MCP servers**: CodeMCP can connect to MCP 2026-07-28 servers defined in `mcp.json` under `.agents`, `.cm` and `~/.cm` (STDIO and Streamable HTTP, older protocol versions are refused). A server does nothing until you trust its exact definition; its tools appear as `mcp__<server>_<tool>` in direct and code mode and go through the same approval, audit and call history as built-in tools. A call whose outcome cannot be known is reported as unknown and never retried. Upstream resources and prompts, OAuth sign-in and per-spawn delegation to managed agents are included.
- **Capabilities page**: the Control Center adds, imports, trusts, connects and signs in to MCP servers, lists their tools, picks a profile, searches the MCP Registry and applies bundles. The former Tools & data "Capabilities" page is now "Runtime features". **Capabilities: Exclude .cm from Git** keeps project-local definitions private.
- **Capability definitions as files**: rules, prompts, custom tools, workflows and profiles under `.agents`, `.cm` and `~/.cm`; skills also load from `.cm/skills`. Skill folders linked outside the workspace are no longer followed and credential files inside a skill are never returned. See `docs/guides/capabilities.md`.
- **Capability controls**: `codemcp.capabilities.enabled` turns upstream servers and definition files off while keeping files, trust and credentials. Profiles narrow built-in and upstream tools and can be chosen per connected client, a server can be disabled for the current session, `agent_spawn` can start a workspace agent definition, and a definition uncovered by removing a higher-priority one must be trusted again.
- **Capability maintenance**: an Overview tab, a lock command that pins a server definition (and `name@version` package) in `capabilities.lock.json`, bundle removal, plugin metadata files (listed, never executed), published JSON Schemas, and call history entries that record which server or definition each call was bound to.
- **Approvals no longer time out with the client**: a call you have not answered after about 20 seconds returns `pending_approval`, and the new read-only tool `approval_wait` (public in code mode too) lets the agent wait for your decision and collect the result. The prompt stays open for 10 minutes, and an approved call runs exactly once even when the client disconnected or called again. A client that has not refreshed its tool list keeps waiting inside the request as before. Clients with an old tool list still get `codemcp.approvals.timeoutSeconds`, and a call made by code in `execute` cannot outlive that run.
- **Workspace switching from Telegram**: an owner you allow (*Switch to another open workspace*, off by default) sees the open VS Code windows on `/workspace` and can activate one. Connections follow without `WorkspaceChanged`; it is refused while work runs or an approval waits, and each client's first change afterwards is returned once so that it reads the new project first.
- **Moving a connection from Telegram**: accounts that decide approvals can also let an OAuth connection follow you to the active workspace, and the agent can wait for that answer.
- **What's New**: after an update CodeMCP offers once to show what changed and what is left to do (**CodeMCP: What's New**, in English and Vietnamese). When a client such as a ChatGPT connector still holds the previous tool list, the Control Center says to refresh it until it lists the tools again or you mark it done.
- **MCP code mode (now the default)**: MCP clients see `search` (find CodeMCP tools by what they do), `execute` (run Python, JavaScript or TypeScript, or call any tool with `action: "call"`) and `approval_wait`, so the tool list costs much less context. Every call keeps the target tool's own permissions and approval. It is inspired by Cloudflare's discovery and code execution model but runs on CodeMCP's local runtimes, not Cloudflare Workers, and code is not sandboxed. Setting `codemcp.mcp.mode` (`direct` lists every tool as before); the Control Center shows the mode and whether clients must reconnect. See `docs/reference/mcp-modes.md`.
- **Problem prompts**: from an error or warning (hover link, Quick Fix, command) or from a stack trace in the terminal, editor or clipboard, copy a short prompt for the agent connected over MCP. The new read-only tool `problem_trace` (also `codemcp://problems`) gives it the code, definitions, references, uncommitted diff and last editor of that line. Setting `codemcp.problems.hover`. `get_diagnostics` now also returns the end of each range and related locations.
- **Opt-in telemetry and support reports**: setting `codemcp.telemetry.enabled` (off by default; one modal question in a release build, and VS Code's own telemetry switch must allow it too) lets the gateway send anonymous counts to the maintainer: runtime start/stop, one `operation.completed` per tool (name, category, outcome code, duration), approvals, install, bootstrap, lost-link and support-report-sent events, with a random install id and never content, paths, arguments, URLs or names. **CodeMCP: Send Support Report...** builds a metadata-only zip, opens it in the editor for you to read, then sends or saves it. Builds without `CODEMCP_TELEMETRY_URL` / `CODEMCP_DIAGNOSTICS_URL` never send. See `docs/guides/telemetry-and-support-reports.md`.
- **Known providers for model endpoints**: adding an endpoint now offers OpenRouter, OpenAI, Anthropic, DeepSeek, Google Gemini, Mistral, xAI and Groq with the address and protocol filled in, so only the API key is asked. Any other API is added by address as before.
- **Python when the machine has none**: if no usable Python 3.9 to 3.14 is found (configured, active environment, project `.venv`, system), CodeMCP downloads CPython from the `astral-sh/python-build-standalone` releases, verifies it like its other downloads and keeps it up to date. It follows `codemcp.assets.autoDownload` and `codemcp.eval.python.enabled`, and has its own section on Runtimes & Assets.
- **Bearer tokens you manage**: a new **Bearer tokens** tab on Authentication creates a token per application with its own permissions (`read` by default), connections (local, Quick Tunnel, Cloudflare Named Tunnel) and expiry (24 hours by default, 7 or 30 days or a date). The value is shown once and only its hash is stored. Lower rights, revocation and expiry apply to open sessions at once; widening access asks first; each token has its own audit identity. A Named Tunnel in OAuth mode accepts a token only when you granted it **Cloudflare Named Tunnel**: existing tokens never get that on their own, and the system token never works there. The older system token keeps working on this computer and on the Quick Tunnel until you disable it on the same tab. See `docs/connections/local-http.md`.
- **Copy URL for each connection**: the Connections page copies the MCP URL of Local MCP, the Named Tunnel, the Quick Tunnel and the separate OAuth Quick session. When there is nothing to copy, the button turns the connection on or says why.
- **Named Tunnel token dialog**: the Named Tunnel tab sets, updates or deletes the tunnel token in its own masked dialog. A replacement that Cloudflare refuses, or that never connects, is not kept and the previous token comes back; deleting asks first.
- **Saved providers and model routing editor**: model endpoints are now profiles made from built-in or your own saved providers (a custom gateway can be saved without a key); models are found automatically when a key is added or replaced, with the reasoning-effort levels the provider reports, and the sync state and time are shown. One editor sets up to 8 models per kind of work with their order and effort, and removing a profile first lists what it affects.
- **Activity panel**: the status chip in the Control Center header opens a live panel with the gateway, workspace, permission mode, one row for each connection (with **Manage**), sign-in methods, running work and what is waiting for you; each row opens the matching page or tab.
- **Code Mode source view**: an `execute` call in Activity shows its code with long string literals folded, and opens the code, input or output in an editor.
- **Capabilities filters and pages**: Tools & resources filters by origin and visibility, long tool and "needs attention" lists are paged, and a tool hidden by a profile links to that profile. While Capabilities are off the page offers **Open setting**.
- **Key or no key**: creating a profile on a custom gateway asks whether to add a key first or create it without one. Adding an account asks its name and its limit of requests at once together.

### Changed

- **Multi-root workspaces: writes and commands name their folder**: with several folders open, a call to a tool that takes `root` and that writes, executes or controls a session must pass `rootId` (from `workspace_info`), or `root` with `rootTopology`; a bare index or nothing is refused. Tools that act on an existing id (a proposal, commit plan, process or debug session) take no folder. Most reads without a selector still use folder 0; `get_diagnostics` without a path and `project_context` cover every folder. Code running in `execute` inherits the folder of the call.
- **`eval` is now `execute`** (also `execute_sessions`, `execute_status`, `execute_interrupt`, `execute_reset`). The old names no longer work; the `codemcp.eval.*` settings, `codemcp://` resource addresses and stored agent tool policies are unaffected.
- **Code mode is the default**: connected MCP clients must reconnect after updating; set `codemcp.mcp.mode` to `direct` if a client needs every tool listed.
- **Authentication**: **OAuth** and **Bearer token** are now two independent switches under **Require authentication**, so both can be on at once, each on the connections that support it. Saving shows what will change, including the connected sessions that will end, and asks you to confirm. Turning authentication off is allowed only for programs on this computer, with OAuth off and no tunnel configured, and lasts until the gateway restarts.
- **Going back to 0.4.0**: Bearer tokens you created stop working and that version accepts its own system token again, even if you disabled it. Telegram is unavailable because its database was upgraded, and model endpoints saved by 0.5.0 are not loaded. Back up `telegram.db` and `managed/endpoints.json` before updating.
- **Forms open in their own editor tabs**: Bearer tokens, endpoint profiles, custom gateways, model details, model routing, the Cloudflare Named Tunnel, OAuth connector clients and MCP servers are each edited in a tab instead of inline forms and chains of prompts. Nothing is written until you press the tab's button or Ctrl+S (Cmd+S); Auto Save and Save All apply nothing. Risky changes show what is in use and what is proposed before a separate confirmation, secrets are asked in masked dialogs, and if the saved values changed meanwhile the tab compares them instead of overwriting.
- **Drafts**: an unapplied form tab keeps its draft in memory for 30 minutes after it closes; the page it belongs to lists it under the selected tab, named after what you are editing, to continue or discard it, and **All drafts in this window** shows every one. Discarding a draft, or replacing your changes with the saved values, asks first. A window reload discards drafts.
- **One place for OpenAI and Local MCP fields**: Settings shows their values and leads to Connections, where they are edited.
- **Vietnamese** text across the extension and Telegram was rewritten for developers; terms such as workspace, endpoint, profile, token and agent stay in English.
- **Focus ring**: every page, form, dialog and menu draws the same single ring in the CodeMCP accent; high-contrast and forced-colour themes use their own focus colour.
- **`project_context` and skills in multi-root workspaces**: sources are labelled by folder and share the budget; a project skill name defined by several folders needs `root` or `rootId`.
- **`get_diagnostics` with `root`** and no path returns only that folder's diagnostics.
- The Camoufox browser is no longer pinned to 152: the newest release that is not a prerelease is installed and kept up to date, downloaded from `mewisme/camoucat-mirror`, an unmodified copy of the publisher's releases. The download is now about 1.3 GB (2.6 GB on disk).
- The docs no longer say "no telemetry": it exists, is off by default and is described in the new guide.
- Downloaded programs on the latest channel (Camoufox, Bun, Python) are now updated on their own, also in a window that stays open, and only the version in use is kept: an older one is deleted once nothing runs it (on macOS and Linux an older browser stays for a day).
- CodeMCP has a new logo, the Monogram, on the Marketplace listing, the Activity Bar, editor tabs, the Control Center header and the documentation, with matching light, dark and high-contrast versions.
- The Workspace, Chat Tasks and Accounts sidebar trees are now one compact CodeMCP view: the workspace and its state first, chat tasks grouped by what needs you, and accounts as short rows with one next step. Each item's next step is a button and every other action is in its row menu.
- **Control Center layout**: pages are between 640 and 1440 pixels wide and centred; a narrower editor scrolls them sideways. In lists with details (Permissions, Plans, Chat tasks, operations) the details open right under the chosen row on pages narrower than 860 pixels, and beside the list from there.
- **One status for each connection**: Connections, Overview, Diagnostics and the Activity panel describe each connection the same way. Diagnostics counts them by state (such as "2 active · 1 off") and names optional services that are failing separately from the core ones. The Quick Tunnel is described as a temporary address, with the Named Tunnel suggested for anything lasting.
- The status bar item shows the CodeMCP logo, followed by a spinner, warning or error sign when something needs attention.
- Activating a window while another one holds the workspace asks first and names that window.
- **Dialogs**: questions with several answers, such as choosing a workspace, are radio lists applied with **Apply**; confirmations focus Cancel first and a click outside never approves.
- **Model routing and effort**: an empty list for a kind of work now lets the gateway choose the models, and a saved effort level that cannot be verified for its model is no longer sent. Existing `endpoints.json` files, profiles, keys and routing load unchanged.
- **Permissions**: The *What each mode does* table is gone. Each mode shows what it allows in its own details, the mode in use is marked apart from the one you are looking at, and only **Switch to** changes it.
- A new look for the Control Center, approval pages and browser viewer: warm neutral colours with one restrained accent in light and dark, tighter spacing, fewer boxes and quieter buttons.
- The Control Center's side navigation is replaced by one header with Overview and the Work, Access, Integrations and System menus, plus a "Find a page" search over every page and section. Pages are reorganized around what needs you: rows instead of wide tables, list-and-detail for tasks and plans, and one primary action per screen.
- Commands sit where they apply: page actions beside the title, a section's actions beside its tabs (folding into a menu, then a tab picker, when space runs out), and Save and Cancel in a header that stays in sight while settings have changes. Telegram pairing shows the QR code beside the code and link; accounts and notification settings unfold one person at a time; direct on/off choices are switches.
- Code, output, logs and diffs use one viewer with syntax colours, line numbers, a wrap toggle and Copy of the original text. An approval shows identical code once.
- Icons are Lucide drawings built into the pages instead of the editor's icon font.
- Anthropic model endpoints recognize OAuth-style tokens (`sk-ant-oat…`), send them as a Bearer token and prepend an OAuth compatibility prefix to the system prompt. Ordinary API keys are unchanged.

### Fixed

- Browser click and submit now wait for the page a slow navigation leads to, instead of reporting the previous page.
- A Telegram notice about a failed call no longer leaves out the reason when it is sent before the call is stored.
- **Multi-root: a reorder or replacement of folders could move a call to another project**: calls, approvals and session grants are bound to the folders they were admitted against and fail when those change; shell and eval sessions, processes, test reports, commit plans, drafts, recorded changes and diffs keep their folder instead of its index; a commit plan or draft cannot apply to another checkout.
- **Multi-root: nested folders** are reported consistently relative to the folder asked about, and a path policy applies through every folder containing a file.
- Installing or updating the Camoufox browser on Windows no longer fails its health check with a "Couldn't load XPCOM" dialog or leaves a browser process behind.
- `code_actions` works on files that are not open in the editor, and `lsp_rename` and `debug_launch` say why the language server or the editor refused instead of `Internal: request failed`.
- Telegram: old buttons no longer all stop working when many were sent, an expired menu button refreshes its screen, messages dropped by the rate limit get one reply, and approval messages left open by a gateway restart say so.
- Updated the bundled WebAssembly runtime (wasmtime 36.0.25) for its security fixes.
- Saving from two tabs or two windows no longer silently overwrites a model endpoint: independent changes are both kept, a conflicting one is shown to you, and a removed profile is not re-created.
- With OAuth off, the new-client form and the OAuth page say so and lead to Authentication settings, keeping what you typed.
- After saving a token, model or OAuth client the page goes to the saved row and says when a filter hides it.
- Searching Settings for a Named Tunnel field that is currently hidden focuses the sign-in method and explains when the field appears.
- Text such as a pasted reply is entered in a multi-line box.

### Removed

- **Roll Back** for downloaded programs (button and command), and the setting `codemcp.assets.maxCacheSizeMB`: older versions are no longer kept.
- The previous hand-written Webviews and the rollback build and package option that shipped them; only the React interface is built.

## 0.4.0 - 2026-12-17

### Added

- **One shared agent browser profile**: every provider account (ChatGPT Web, Gemini Web) now signs in to the single `managed-agent` profile `auth/managed-agents`, so the agent backends run in ONE Camoufox browser with one tab per agent or check instead of one browser per account. The first time the browser program is available, the sign-in cookies of the old per-account profiles are copied into it and each account is probed in a background tab; the browser's windows open as tabs of one window and a shared browser stays up for 90 seconds after its last tab closes so back-to-back checks reuse it. Only when every probe sees a signed-in page are the old profiles deleted. Otherwise nothing is deleted and CodeMCP asks whether to delete them and sign in again or keep them (owner methods `accounts.migrate`, `accounts.migrateResolve`).
- **System notification for a waiting prompt**: when an approval or an OAuth access request is open for 3 seconds in a VS Code window that is in the background, the gateway shows one operating-system notification (Windows toast, macOS `osascript`, Linux `notify-send`). It says only that something is waiting, never what. Setting `codemcp.approvals.notifyWhenUnfocused` (on by default); the window reports its focus through the owner method `attention.set`.
- **Work plans and plan mode**: a plan is a workspace-owned Markdown document with a structured ledger (locked decisions with reasons and
  rejected alternatives, open items, risks, sources with evidence tags and the step graph), kept in a private store with immutable
  revisions and compare-and-swap writes. New tools `plan_list`, `plan_read`, `plan_history`, `plan_status`, `plan_lint`,
  `plan_implement_prompt`, `plan_create`, `plan_update`, `plan_patch`, `plan_ledger_update`, `plan_comment`, `plan_withdraw`,
  `plan_submit`, `plan_progress`, `plan_complete`, `plan_archive`, `plan_restore`, `plan_delete` and `plan_mode_enter`; resources
  `codemcp://plans`, `/<id>`, `/approved`, `/revisions/<n>`, `/comments`, `/ledger`; a guide `codemcp://help/plans/workflow` and a `plan`
  prompt. `plan_mode_enter` limits one main MCP session to reading, plan edits and read-only research agents while every other agent
  keeps working; only the owner ends it. A person approves one exact revision in the Control Center (Plans); no tool, Telegram answer
  or session grant can. See [Tools](docs/reference/tools.md#plan-mode).
- **Rules from memory**: `project_context` has a new `memory` source that lists the `instruction` and `preference` entries of
  workspace and user memory. Entries the user verified in Manage Memory are listed as rules; unverified ones follow as labelled
  notes (at most 10, clipped first). A new `learn` tool lets an agent save a lesson as such an unverified note without editing
  `AGENTS.md`; it is a write (permission mode applies) and is never delegated to a managed agent. Memory text stays data and
  cannot change tool policy. The MCP `initialize` instructions now tell the agent to call `project_context` at the start of a
  session, and `workspace_info` reports `projectContext` (the call to make and how many memory rules and notes exist) for clients
  that ignore those instructions.
- **Model and effort for managed web agents**: the readiness check reads the models and reasoning-effort levels the signed-in
  account's picker offers; `agent_fanout` shows them per backend (`capacity.backends[].catalog`), and `agent_spawn` `model` and
  `effort` are validated against them and selected in the page before the prompt is sent (Gemini model and thinking level,
  ChatGPT model and effort slider). Managed agents on one provider profile share one browser, one tab each, up to the managed
  agent limit. Two owner ceilings keep subagents on mid-tier models: `maxModelTier` (default 3, balanced; flagships such as
  Astra, Carbon and the `Pro` variants need 4) and `maxEffort` (default `high`), set per backend from the Backends page or
  `managed.configure`.
- **Full Control no longer asks during a claim window**: while a managed agent waited for its claim, the claim guard asked the
  owner for every effectful call of an unbound session even in Full Control, so starting a second web agent (or any write)
  next to a connecting one timed out on a prompt. Full Control now asks nothing there either; Auto Execute and Trusted
  Workspace keep the guard, scopes, review and audit apply in every mode.
- **Window mode of the agent backends**: the setting `codemcp.browser.agentMode` (`headless` by default, `headed`) chooses
  whether the browser profiles of ChatGPT Web and Gemini Web work in the background or in a visible window, so you can watch an
  agent work. It is shown on the Browser page and in Settings > Browser; a browser that is already running keeps its mode until it
  closes, and signing in is always a visible window. It replaces the development-only `dev-headed` file.
- **`agent_poll` replaces `agent_wait`**: `agent_poll {agentIds, timeoutMs?}` polls one or many agents (up to 16; managed
  agents and chat tasks in separate calls) and answers with each agent's state, latest progress and result, plus `allDone`,
  `pending`, `pendingIds` and a `next` sentence telling the model to poll again with the pending ids while any is still working.
  It waits at most 30 s (default 25 s, under a client's tool-call limit) and returns early when an agent that was going ends.
  The managed-agents guide, `agent_spawn` and `agent_fanout` now tell a model to split a heavy job into independent scopes,
  ask `agent_fanout` for batches, spawn one agent per scope and poll them all until done before answering. `agent_wait` is removed.
- **Managed agents whose connection changes between calls** (Gemini opens a new MCP session for each tool call):
  `agent_reasoning`, `agent_checkpoint` and `agent_complete` accept the agent's `agentId` and `claimToken`; a call that proves
  them takes over the claimed attempt, so the agent can complete. The bootstrap tells web agents to pass both on those
  calls. A ChatGPT model/effort pick waits for the picker to be drawn and an effort error now names what failed.
- **Permission prompts allowed for managed web agents**: while a managed agent runs, the driver presses the provider's own
  allow button (found by meaning, in dialogs and the newest answer, never a refusal) when ChatGPT or Gemini asks to approve
  a tool call or to turn the connector on. The gateway's policy remains the guard; a prompt it cannot recognise still ends
  the attempt as `provider_approval_pending`.
- **Camoufox browser** for the browser tools, managed web agents and provider sign-in: one Rust-native runtime drives the
  modified Firefox over its automation pipe, with no Node, Python or Playwright. The browser is downloaded and verified from
  Runtimes & Assets (never bundled in the extension). Three isolated profile kinds (agent accounts, persisted tool profiles you
  grant to a client, and private per-session profiles), Headless or Headed per profile or session, 40 `browser_*` tools (tabs,
  evaluate, accessibility tree, storage and cookie import/export through protected files, network, console, downloads,
  emulation, HAR), a live viewer in its own editor tab with exclusive control, and a Browser hub in Control Center. Private and
  loopback destinations are refused unless you allow them. Camoufox is the only browser engine: there is no Integrated Browser,
  no installed Chrome/Edge/Chromium and no setting, command or button that chooses a browser, a Chrome profile folder or a
  connector app id; old settings and accounts that named them still load and are ignored (nothing is copied or deleted). See
  [Browser tools](docs/guides/browser.md).
- **Managed agents run on any backend you turn on.** The managed agent is no longer tied to ChatGPT Web: each backend is optional and
  off by default, and with none on the rest of CodeMCP works as before. The backends are ChatGPT Web, Gemini Web
  (read-only: Google asks for a manual confirmation of write actions and CodeMCP never presses it) and **Model API**, where CodeMCP
  calls OpenAI Chat Completions, OpenAI Responses or Anthropic Messages endpoints you configure, with several accounts per endpoint, a
  cooldown after a rate limit, model discovery, capability overrides, default models per kind of work and mandatory budgets. API keys
  stay in the editor's secret storage and the gateway's memory. The two web backends are against the providers' terms as written:
  each is your own decision, opt-in with an acknowledgement and off by default; Gemini Web was added without a live
  run against the real site ([provider terms](docs/concepts/provider-terms.md)).
- **Agent backends** page in the Control Center: turn backends on and check their readiness, order them, manage model endpoints,
  accounts and models, set a scope limit and budget per backend, how many agents run at once, a list of paths no agent may touch, and
  the guard for unclaimed sessions. See [Agent backends](docs/guides/agent-backends.md).
- **Routing and failover.** `agent_spawn` without `backend` runs on the first enabled backend of your order whose scope limit covers
  the scopes; a failed attempt moves to the next backend, one attempt per backend, and an attempt that may already have reached the
  provider is never retried. `agent_fanout` shows the route of each task. Attempts show their backend, route (endpoint, account,
  model, effort) and usage. `agent_spawn` also takes `model`, `effort`, `workload` and `budget`, and `eval`'s `agent()` accepts the
  same options.
- **Per-agent policy.** `agent_spawn {policy}` limits the tools an agent may call and the paths it may read and write (gitignore-style
  globs, deny wins). The gateway and the editor enforce it at the file boundary, a rename or multi-file edit that touches an outside
  path is refused as a whole, and tools that cannot be confined (commands, processes, tests, debugging, the browser) are refused once
  paths are set. There is no OS sandbox: a command an agent may run is not confined to the paths.
- Every unattended agent, on any backend, asks with the full AUTONOMOUS approval (backend, scopes, restrictions, failover list, the
  whole task); an unknown backend is refused. While an agent waits for its claim, effectful calls of sessions bound to no agent ask for
  approval in Auto and Auto Execute (the claim guard, on by default; Full Control asks nothing).

### Changed

- **The background readiness check of an agent backend runs once** when VS Code starts (or when its browser is installed or its account is signed in) instead of every few minutes, and again only while it fails: 1, 2 and 4 minutes later, then not any more. The check you start yourself is unchanged.
- **Forget sign-in data** removes the account's sign-in cookies from the shared agent profile instead of deleting a profile folder; the other accounts stay signed in.
- **Commit plans are read only at `codemcp://git/plans/<id>`.** The `codemcp://plans/<id>` alias of 0.3.0 now belongs to work plans.
- **Backends and accounts.** A *backend* is where a managed agent runs (`chatgpt-web`, `gemini-web`, `model-api`) and an
  *account* is the sign-in of a web backend, Gemini Web included (managed only, no chat task). The Providers page is gone: each web
  backend's card on the **Agent backends** page carries its account (Sign in, Done signing in, Check sign-in, Disconnect, Forget
  sign-in data) and, for ChatGPT Web, the privacy and chat-task settings; the sidebar view is **Accounts**. `agent_spawn`
  and `review_assist` take `backend`; `provider` stays as a deprecated alias for one release (both with different values is refused).
  The VS Code commands are `codemcp.account.*` and the sign-in state file is `accounts.json`.
- The managed-agent settings moved from one `managed/config.json` to a backend-neutral `config.json` plus one file per backend and
  `endpoints.json`. The old file is migrated once, forward only, into `backends/chatgpt-web.json` and kept as `config.json.v1`; the
  old `managed.configure` keys still work and apply to the first backend. See [Configuration](docs/reference/configuration.md#managed-agent-settings).
- **Claude Web is removed.** The `claude-web` backend and its account are gone, leaving ChatGPT Web, Gemini Web and Model API. Existing
  Claude records, backend files and tasks are ignored on load and left on disk; a spawn naming `claude-web` is refused as an unknown backend.

### Fixed

- A kept Camoufox profile that remembered a proxy from an earlier run no longer breaks a browser started with private networks allowed; the browser now always starts with no proxy in that case, so ChatGPT Web and Gemini Web no longer both report "not signed in".
- The OpenAI tunnel and the Cloudflare Named Tunnel now reconnect by themselves. A tunnel that ended on its own (credentials
  rejected with `401`/`403`, the Edge refusing the connector, or a stopped connection) used to stay down until you pressed
  Reconnect; the gateway now starts it again, waiting 10 s longer after each failed attempt up to 5 minutes. Turning the tunnel
  off, clearing the credential or saving new settings still stops it for good. Quick Tunnels are unchanged. See
  [OpenAI tunnel](docs/connections/openai-tunnel.md) and [Cloudflare](docs/connections/cloudflare.md).

## 0.3.0 - 2026-12-15

### Added

- **Telegram integration** (off until you add a bot token): watch CodeMCP from a private chat with your own bot. The bot token stays
  in the editor's secret storage; the gateway polls the Bot API, so there is no public endpoint. Pairing uses one short-lived code
  (QR, link or `/start <code>`) and nothing is paired until you approve the request in VS Code, with the Telegram user ID shown.
  Roles (owner, operator, viewer), per-account feature switches, notification preferences and an activity log live in
  Control Center > Telegram. See [Telegram](docs/integrations/telegram.md).
- A button-driven chat: `/menu` and its commands (status, workspace, agents, operations, approvals, recent calls, usage,
  connections, diagnostics, accounts, stop, notify, account, ping, help, plus logs, permissions, browser and providers) edit one
  message in place, with refresh and self-refreshing views. Typing `/` lists the commands each account may use, in the bot's language
  (English or Vietnamese, matching the editor language at first setup and changeable in Control Center).
- Telegram can decide approvals: a waiting approval goes to accounts that may decide, with the exact summary and preview, and races
  the answer against the window prompt. Allow is offered only when the whole preview was delivered; otherwise only Deny is.
- Telegram can show operation details, masked call history, permissions, browser and provider screens, and run confirmed controls
  (release the workspace, test or close the browser, verify or disconnect a provider). Telegram can never change settings, roles or
  permissions.
- Notifications with a shortcut to the matching screen for pending approvals, failed tool calls, agent state changes, editor
  connection changes and security notices. A failed-call notice names the tool and error code and, at standard and detailed levels,
  the masked start of the error. New accounts start at the standard level. Stopping an operation or cancelling an agent from
  Telegram needs an explicit second confirmation and is off until you enable it. A pause (1 h / 8 h) silences everything except
  security notices. Telegram activity is shown as a table in Control Center.
- An OAuth connection approved for one workspace no longer stays locked to it after you switch: its next call asks you, in the
  window that holds the new workspace, whether the connection may follow you. Approving moves it (permissions, tokens and expiry
  unchanged); denying leaves it where it was, and an unanswered request is not repeated for a minute.
- OAuth clients you own: create and delete confidential clients from the Authorized clients page (the name is optional); the client
  secret is shown once and stored hashed; the token endpoint accepts HTTP Basic and post authentication. Revoked grants can be
  deleted permanently after confirmation, and clients and grants are listed in tables. Call history and tool-call tables name the
  OAuth client that made a call.
- Dynamic client registration is lenient: it answers with the values CodeMCP supports instead of refusing secrets, grant types or
  scopes, and a long opaque `state` (up to 8192 characters, as Gemini sends) is accepted.
- Command output is condensed by the engine's minimizer for every shell (the native module exports `minimizeOutput`), reported as
  `filterSource: codemcp-minimizer`; the git filter lists at most 40 paths and says how many it left out, and the complete output
  stays readable through `artifact_read`.
- Confirmations, text inputs and choices started from the Control Center appear as dialogs on the page (one at a time; they are
  refused if the page is hidden, reloaded or closed). The same questions from the Command Palette use the editor's modal dialogs,
  Input Box and Quick Pick; long searchable lists stay Quick Picks.
- Managed agents and tool calls are tables, and a row opens its details in a separate tab. A managed agent that never ran (no
  attempt, no children) can be deleted. The tool-call table reads the newest 100 calls and loads more as you page.
- Path fields have a picker, number fields a stepper, and a list and its details are separated by a draggable, keyboard-operable
  handle. Pages no longer repeat that everything is fine; recent edits and commit drafts are searchable tables; agent counts are
  shown as a distribution bar.

### Changed

- **Commands run in the bundled bash engine first.** With `shell` absent or `auto`, `run_command` uses the embedded bash engine, also
  on Windows, and only a host without the worker falls back to PowerShell 7, Windows PowerShell and cmd (Windows) or `/bin/sh`.
  `shell: "native"` keeps the platform shell; `embedded` still requires the engine. The approval prompt names this rule and approves
  `auto` separately from `native`. Tool descriptions and guides now tell callers to write bash.
- The Control Center and the approval, OAuth consent, OAuth rebind and Telegram pairing pages are rebuilt with React 19, Tailwind
  v4 and shadcn/ui on Radix, one build per page, with a container-width responsive layout, tables with sort, search, filters,
  pagination and column visibility, and section choices drawn as line tabs. The host still builds every snapshot and decides every
  gate; the pages only send decoded message shapes. The packaged pages contain no network access and no Base UI.
- Editor text is now keyed catalogs (`en`, `vi`) with a typed `t()` for the host and the pages, replacing English-as-key bundles;
  plurals follow each language's CLDR forms. Button and command labels no longer end in an ellipsis (progress text keeps it), and
  Telegram unsupported-feature reasons and the CI event are shown in the editor language.
- The Telegram bot's Vietnamese wording is more natural, and every bot sentence lives in `locales/en.toml` and `vi.toml`.
- The approval summary shows the whole browser URL instead of clipping it at 600 characters.
- README version and install badges use vsmarketplacebadges.dev; documentation states VS
  Code compatibility without naming other editors.
- Internal: the bundled shell engine crates and their environment switches use CodeMCP names (`CODEMCP_` instead of `PI_`/`OMP_`;
  licence and provenance are unchanged); unused dependencies were removed from the shell utilities.

### Fixed

- An OAuth grant is refused for a deleted owner-created client, and deleting one purges its pending consents and unredeemed codes.
- An empty heartbeat file read mid-write is read as unknown instead of epoch 0.
- Workspace and Needs Your Attention card actions use the same full-label buttons and no longer overflow their card; the Radix switch thumb, number steppers and form control alignment are corrected.
- Dependencies: `ecdsa` updated to 0.17.1 (RUSTSEC-2026-0675, P-521 prehash nonce reuse; the Access JWT verifier only verifies) and
  the `vsce` `minimatch` override raised to 11.0.10 or newer.

## 0.2.0 - 2026-12-14

### Added

- Call history: every tool call, from every ingress and from eval, is recorded in a durable local store with its input and result
  masked before they are queued; the store is bounded by age, count and size, survives restarts, and marks calls interrupted by a
  crash as `unknown`. A call also links to the process, test run or browser session it started.
- **Activity & Data** explorer in the Control Center: a live, searchable list of calls with a detail view, and the masked output of a
  running command followed live. See [Activity and call history](docs/guides/activity-and-call-history.md).
- Marketplace and Open VSX listing: the extension is categorised as AI, with keywords, a gallery banner, homepage, issue and Q&A links.

### Changed

- The Control Center and the approval page share one layout. Pages and forms now use the full width of the editor tab instead of a
  fixed maximum width, navigation and action buttons follow one responsive layout, and actions appear next to the item they act on.
- The extension description and README open with what you can do with CodeMCP rather than how it is built.

### Fixed

- The GitHub Release job downloads the release artifacts from the right repository.

## 0.1.0 - 2026-12-11

### Added

- Model-facing text in one reviewed place (`prompts/`): every tool description is a Markdown file embedded at build time (tool names, schemas and
  categories stay in Rust), detailed help guides are served read-only as `codemcp://help/<id>` through native `resources/read` and
  `resource_read` (including a status page rendered from the workspace host's own facts), and nine workflow templates are
  served through MCP `prompts/list` and `prompts/get` in both protocol eras (text only: they run nothing and grant nothing). The
  modern era now also carries the required caching hints on list and read results. The descriptions in `tools/list` are
  shorter than the literals they replace.
- Rust MCP gateway managed by the extension: modern (`2026-07-28`) and legacy MCP revisions, the Tasks extension, loopback
  streamable HTTP with bearer authentication and Origin/Host protection.
- One active workspace per machine across windows, with generation fencing, handoff and reconcile of blocked workspaces.
- Editor-native tools: read with revisions, list, search, diagnostics, symbols, definitions, references, structural AST search,
  verified edits, Git planning and atomic commits, debug and test tools, `run_command` in a visible terminal, all behind
  approvals.
- Permission modes (Read Only, Ask for Approval, Auto Execute, Trusted Workspace, Full Control), an operations view that lists
  and stops what is running, and release-blocker reporting on deactivation.
- OpenAI Secure MCP Tunnel client and embedded Cloudflare Named and Quick Tunnels (Access JWT verification or OAuth).
- Embedded OAuth 2.1 authorization and resource server with consent in the editor, scoped grants, revocation, automatic public
  address selection (Named Tunnel in OAuth mode, otherwise a Quick Tunnel) and a switch between them.
- Browser tools on the Integrated Browser or an opted-in installed browser; person-mediated chat tasks for ChatGPT Web and
  Claude Chat; opt-in managed ChatGPT Web agents with claims, scoped children and recovery.
- Skills, project context and private SQLite memory with provenance.
- Approvals and OAuth consent open a themed page directly (no notification or Quick Pick first) showing the exact command, file
  content or code with the shell that runs it; read-only **Open in Editor** and **Open Diff** previews open beside the page.
- A change journal of edits applied through CodeMCP (per-line salted digests and authors, in memory only, no source text),
  `changes_list`, line attribution and agent-aware commit drafts (`git_draft`, `git_commit_plan` with `draftId`) that reuse the
  existing approval and alternate-index commit; a Changes page with the editor's own diff and a read-only Capabilities page.
- Asset manager that provisions runtime programs (Bun first) after startup into private extension storage on the host that runs
  them: official `oven-sh/bun` release resolved to a concrete stable tag, SHA-256 from GitHub verified against the streamed archive
  (no digest, no install), safe extraction, smoke test before use, cross-window lock, last-known-good rollback and leases; the
  VSIX never contains Bun. Setting `codemcp.assets.autoDownload` turns automatic downloads off.
- **Runtimes & Assets** page in the Control Center: Bun's channel, installed release, size, verification exactly as recorded, last known good, download progress and speed and offline or rate-limit warnings, with Retry, Reinstall, Roll back, Clean up and Cancel download; the Python interpreter found (version and source, never a path); the grammar summary; the live eval kernels (runtime, idle or running, age; never code or owners) with Stop and Reset; what is unavailable and why; and the trust notes (eval is not a sandbox, where Bun comes from, Python is optional, remote hosts, offline). Every button is confirmed where it discards something and checked again by the workspace host.
- Settings `codemcp.eval.bun.enabled`, `.releaseChannel` (`latest`, `pinned`, `installed`) and `.version`, `codemcp.eval.python.enabled` and `.interpreter`, `codemcp.assets.updateCheckIntervalHours` and `codemcp.assets.maxCacheSizeMB`, all applied without a reload; turning a runtime off stops its kernels.
- `eval` can opt in to background jobs (`background: true`, `foregroundMs`): a cell still running after the foreground wait returns a job id, stays one stoppable cell in Operations with its original timeout, and its result is read with `eval_status {jobId}` (optionally waiting) or stopped with `eval_interrupt {jobId}`; the approval says the code keeps running, and a job ends with the workspace activation.
- Eval cells can start and orchestrate managed ChatGPT Web agents: `agent()` handles (`status`, `wait`, `cancel`, `output`, `send`), a `wait()` barrier with ordered per-handle results, and a bounded `workpool()` with dependency waves, priorities and cancellation, in both Python and Bun. Every start is an ordinary approved `agent_spawn` of the caller (scopes never exceed the caller's, depth 1, at most 8 starts and 4 working per eval call), agents end with the eval call, an unavailable backend is an explicit `UnsupportedCapability`, and `completion()`/`judge()` are not offered because CodeMCP has no model-completion capability.
- Eval rich output: pandas/polars tables, numpy arrays, matplotlib/PIL images, Bun records, image bytes and Blobs as bounded structured displays with a short model-readable summary; large images are stored as artifacts; long streams (100 MiB class) stay bounded, are kept as a capped paged artifact and every shortfall is reported.
- Running program downloads are operations (*Program download*): listed on the Operations page, stoppable, and never a blocker of Deactivate; code kernels and cells have their own filters there.
- Stored command output: `artifact_read` pages the complete masked output of a long command, process or test run.
- A bounded parse cache with incremental reparse for structural search, outline and rewrite, identical in results to the uncached engine.
- Sidebar views, the Control Center with settings forms, diagnostics, and English and Vietnamese localization.
- Release tooling: package verification (paths, credentials, private references), checksums, CycloneDX SBOM, release manifest,
  `cargo deny` policy, build-path removal in release builds.

### Changed

- The Cloudflare connector is embedded in the gateway: no `cloudflared`, no child process, no origin port. The settings
  `codemcp.cloudflare.cloudflaredPath`, `cloudflaredSha256` and `named.originPort` are ignored; a stored Named token keeps
  working. With UDP blocked the tunnel stays `retrying`.
- The local MCP HTTP endpoint is **off by default** and toggled at runtime with `codemcp.localHttp.enabled`. While off there is no
  listening socket, token or `mcp-endpoint.json`; enabling rotates the bearer token and disabling revokes it.
- One extension (`mewisme.codemcp`, `extensionKind: ["workspace","ui"]`) and one VSIX per platform. The gateway and the single
  active workspace are per host machine.
- Browser tools use exactly two backends and never fall back from one to the other.
- Chat tasks are conversations the person carries out by hand; unattended use is recorded as `provider_blocked`. Replies are untrusted.

### Security

- A permission mode change is saved before it takes effect and ends session grants in the same step.
- OAuth consent is bound to the window, workspace and activation generation it was requested for; OAuth settings changes are
  all-or-nothing and revoke the grants of a previous issuer only once the change is in force.
- Read, search, structural search, outline, hover, edit and instruction-file paths share one boundary that applies the
  credential-file rule to the canonical target, so links to credential files are refused.
- A timeout or cancellation of a process tree reports whether the tree is gone, has survivors or could not be inspected;
  unverified processes stay on record.
- Git commit plans commit exactly the approved content and refresh the user's index under Git's lock protocol.
- Deactivation is refused while any blocker remains, when the workspace host does not answer, or when a host resource is unproven;
  overlapping deactivations hold the quiesce fence until the last one ends, and open calls beyond the newest 500 rows stay listed.
- Output is masked before it is truncated, an unfinished private key stays suppressed across any number of chunks, and command
  and eval input is not recorded in logs unless `codemcp.logs.logInput` is turned on.
- Git filters that run custom commands are refused; Git output cut by a size limit is never reported as success.
- A new file cannot be created beneath a link that leads into a credential location, and percent-decoded paths are checked again
  for control characters.
- Execution logs are read in bounded pages, kept in a private user-only folder, protected from another window's cleanup while
  their window runs, and a cleared log cannot reappear. Stale gateway exit events cannot clear a newer gateway.
- Output masking handles secrets split across chunks; a damaged native module is rejected against its integrity record before
  it is loaded.

### Known limitations

- Packages are unsigned; only `win32-x64`, `linux-x64` and `darwin-arm64` (Apple silicon) are built.
- The real OpenAI service, a real Cloudflare Named Tunnel and the live ChatGPT and Claude pages are not covered by automated tests.
