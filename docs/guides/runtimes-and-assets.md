# Runtimes & Assets

**Language:** English · [Tiếng Việt](../vi/guides/runtimes-and-assets.md).

The **Runtimes & Assets** page of the [Control Center](editor-ui.md) (System → Runtimes & assets, or the *Runtimes* row
on Overview) shows what the [`execute`](../reference/eval.md) tool runs on and what CodeMCP downloaded for it. It reports only what the
workspace host's Asset Manager and Eval manager say; a fact the host did not send is shown as unknown, and while the workspace
host is not connected the page says so instead of showing the last thing it knew. The page updates while it is open.

## What the page shows

| Section | Shows |
| --- | --- |
| Summary and **What is unavailable, and why** | Which runtimes are ready, and one line for everything that is not: platform not supported, runtime missing or turned off, workspace not trusted, no active workspace. Also the host's platform and, in a remote window, the remote kind (WSL, SSH, container) |
| JavaScript and TypeScript (Bun) | Status, release channel, the installed release tag and version, size, when it was installed and last checked, the download's phase, bytes and speed while it runs, and the verification (below). Warnings for offline, GitHub's rate limit (with when to retry), a failed install (with its code) and an unsupported platform |
| Browser (Camoufox) | The Camoufox program the browser tools run on: status, the installed release, its real installed size, the build for this machine, and measured download and unpacking progress. Before it is installed, how large it is. Warnings for offline, GitHub's rate limit, a failed install or update and a platform it has no build for |
| Python | Version and where it was found (your setting, the active environment, the project's virtual environment, the system Python or the one CodeMCP downloaded), never a path. When none is usable: why. The Python that CodeMCP downloads has its own section with the same facts and buttons as Bun |
| Syntax grammars | How many are built in, downloaded and verified, not installed or damaged, and whether downloads are allowed |
| Active eval kernels | One row per live kernel of the active workspace: runtime, whether a cell is running or it is idle, how long it exists. No code, no session name, no path, no owner |
| Downloads in progress | Running installs, with a **Cancel download** button |
| Settings | The [runtime settings](#settings), edited in place |

**Verification** is shown exactly as the Asset Manager recorded it: `github-digest`, *not signed*. It means GitHub's published
SHA-256 for the release asset matched the bytes that were downloaded. That proves the archive is the one GitHub serves for that
release; it is not a signature by the Bun team.

## Actions

| Button | What it does | Asks first |
| --- | --- | --- |
| Retry | Starts the download again after a failure or when nothing is installed | no |
| Reinstall… | Downloads a fresh copy and replaces the active one only after it is verified | yes |
| Clean up… | Deletes superseded versions that nothing is using | yes |
| Cancel download | Stops a running download; what was installed is untouched | no |
| Stop… / Reset… (a kernel) | Ends the kernel and its processes, or restarts it with empty variables | yes |

A button that cannot be used stays visible with the reason next to it (for example *The Installed only channel never downloads*).
The page never runs anything by itself: each button maps to an extension command, asks in a Quick Pick where the table says so, and
the workspace host checks the request again against its live state before doing anything. A stale or forged id is refused.
The same commands are in the Command Palette (**CodeMCP: Retry Runtime Download**, **Reinstall Runtime…**, **Clean Up Old
Runtime Versions…**, **Cancel Runtime Download**).

Running downloads are also **operations**: they appear on the Operations page (kind *Program download*), can be stopped there, and
never block *Deactivate*, because a download belongs to CodeMCP, not to a workspace. Stopping reports *confirmed* only after the
download has actually ended.

## Updates and old versions

An installed program on the latest channel (Camoufox, Bun on `latest`, the downloaded Python) is updated without asking, at startup and
while a window stays open: once the update check interval has passed, the new version is downloaded, verified and tested, then becomes
the active one. Nothing is updated while `codemcp.assets.autoDownload` is off or its runtime is turned off, and a pinned Bun stays
pinned. Only the active version is kept. A superseded one is deleted once no kernel uses it and, on Windows, once it is no longer
running; on macOS and Linux an older Camoufox stays for 24 hours after the new one was installed. What an interrupted install left
behind is deleted as well. There is no roll back, and an update never replaces a version with an older one.

An update never holds up a cell: a kernel starts on the installed version while the new one downloads, in this window or another. When
GitHub cannot name a release (no network, a rate limit, a proxy or sign-in page, a release it withdrew), the installed version keeps
running, the page shows the reason, and CodeMCP asks again later. An update that fails or is cancelled leaves the installed version
*Ready*; the page says why, and **Retry** tries again. Looking at this page never downloads anything.

Before a download CodeMCP checks that the archive and the unpacked program fit on the disk. When they do not, or the system refuses to
write a file, the message says so.

An interrupted download (a lost connection, a sleeping computer, a closed window) is kept and the next attempt continues from there;
a part nobody continues is deleted after 7 days, and **Cancel download** deletes it at once. **Reinstall** first checks that the
program is not running: with a leased kernel, or on Windows any open Camoufox window, it stops before downloading and says what to close.

## Python

While the workspace is not trusted, no Python inside its folders is started, not even a configured one; CodeMCP looks again when
you grant trust.

CodeMCP uses your own Python when it can: the configured interpreter, the active environment, the project's `.venv`, then the system
Python. Only when none of these is a usable CPython 3.9 to 3.14, and no interpreter is configured, it downloads the newest supported
version from the [`astral-sh/python-build-standalone`](https://github.com/astral-sh/python-build-standalone) GitHub releases into
private storage, in the background after startup or when a cell first needs it. `%pip install` in such a kernel goes into the kernel's
own package folder, not into the downloaded Python.

## Settings

| Setting | Default | Effect |
| --- | --- | --- |
| `codemcp.eval.bun.enabled` | `true` | Allow JavaScript and TypeScript in eval. Off stops Bun kernels and any Bun download; a Bun cell then fails with the reason |
| `codemcp.eval.bun.releaseChannel` | `latest` | `latest` follows the newest official release; `pinned` installs exactly `codemcp.eval.bun.version`; `installed` never downloads |
| `codemcp.eval.bun.version` | empty | The exact release for the pinned channel: `1.2.3`, `v1.2.3` or `bun-v1.2.3` |
| `codemcp.eval.python.enabled` | `true` | Allow Python in eval. Off stops Python kernels and any Python download |
| `codemcp.eval.python.interpreter` | empty | Full path of the Python program to use; empty finds one automatically. It is the only candidate when set |
| `codemcp.assets.autoDownload` | `true` | Download programs in the background after startup. Off keeps CodeMCP offline; **Retry** and **Reinstall** still download because you asked |
| `codemcp.assets.updateCheckIntervalHours` | `24` | How long a looked-up latest release is trusted before GitHub is asked again |

All of them apply right away, without reloading the window: the runtimes are probed again, a changed channel or version installs
in the background (unless automatic downloads are off), and a runtime that was turned off has its kernels stopped. A value that is
not valid is ignored, the page says which and why, and the previous valid choice stays.

## The Camoufox browser

Camoufox is a separate, large download (about 1.3 GB, 2.6 GB on disk once unpacked), kept in its own private storage in the extension's global storage and never in the VSIX or your project. It is owned by the same extension host that runs the gateway, apart from the Bun and Python manager, and uses the same checks: the newest release of `mewisme/camoucat-mirror` that is not a prerelease is installed, only GitHub's published SHA-256 is accepted, the archive is unpacked only if every entry is a plain file or directory inside the install (no links, no escapes, size and count limits), the program must report the release version before it is used. A download that drops continues from where it stopped, also after the window was closed; **Cancel download** removes what was fetched. Builds exist for Windows x64, Linux x64 and arm64 (glibc), and macOS x64 and arm64; on any other system the page says so and nothing is downloaded. Background installation follows `codemcp.assets.autoDownload`; with it off, **Retry** installs on demand. Once an install is ready the gateway is told where the program is; if it is removed, the gateway is told it is gone.

## Good to know

- **Bun is a supply-chain decision.** It is downloaded from the official `oven-sh/bun` GitHub release into the extension's private
  storage on the host that runs it, never into your project and never inside the VSIX. Turn `codemcp.eval.bun.enabled` or
  `codemcp.assets.autoDownload` off to avoid it.
- **`execute` runs arbitrary code with your permissions.** It is not a sandbox. See [Eval](../reference/eval.md#trust-this-is-arbitrary-code-execution).
- **Python is optional.** With one of your own on the machine nothing is downloaded for it.
- **Packages.** Installing project packages from a cell (`pip`, `bun add`) runs their install code as you.
- **Remote windows.** In WSL, SSH and dev containers the programs run on the remote machine, so a Linux Bun is downloaded there; the
  page describes that host.
- **Offline.** An installed version keeps working. A missing one is not downloaded until you are online and use *Retry* (or turn
  automatic downloads on).
