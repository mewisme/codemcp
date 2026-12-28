# Changelog

All notable changes to CodeMCP for VS Code (the `vscode` branch; `legacy` holds an unrelated product). Release tags are `vX.Y.Z-vsc`; package versions carry no suffix.

## Unreleased

### Added

- **Subagent**: MCP clients can give one bounded job to a model you configured, with `subagent_start`, `subagent_get`, `subagent_list`, `subagent_wait`, `subagent_cancel` and `subagent_capacity`. A run works with the rights of the client that started it, narrowed by the scopes it asked for, your ceiling and the paths you deny. Every start and every tool call that needs approval still asks you. A run has a budget of requests, tool calls, tokens and time, and is not kept after the gateway restarts. Subagents are off until you turn them on. See [Subagent](docs/guides/subagent.md).
- **`subagent()` in `execute`**: Python and JavaScript cells can start runs and wait for their results. Runs a cell started end with its call.
- **One Subagent page** in the Control Center, with **Runs**, **Models & Providers** and **Routing & Limits**.
- **Delete the old sign-in profile**: the Browser page lists the browser profile that earlier versions used for ChatGPT and Gemini sign-ins, and can delete it.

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
- VS Code Stable, Insiders and VS Code profiles that share the gateway no longer overwrite each other. A window that connects sends only what you set in that editor, and it does not replace what another open editor set. The Connections page shows a connection that is on because of another editor, with a button to turn it off.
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

#### Documentation

- The descriptions of the Auto Execute and Trusted Workspace permission modes now say that code cells and scripts in web pages also start without asking.

#### Packages

- The Linux package now runs on x64 systems with glibc 2.17 or newer. Before, it needed glibc 2.38, which Debian 12 and Ubuntu 22.04 do not have.

### Removed

- **Website agents and account sign-in** for ChatGPT Web and Gemini Web, with the account pages and commands. Sign-ins saved by earlier versions stay on disk until you delete the profile on the Browser page.
- **Chat tasks**, with the tool `review_assist`, the **Agents** page and the `codemcp://agents` resources, and joining a plan session as a managed agent.
- Settings `codemcp.browser.agentMode` and `codemcp.providers.verifyInContext`, which only served these features.
- Telegram commands `/agents` and `/providers`. Runs are under `/subagents`.

### Fixed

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
