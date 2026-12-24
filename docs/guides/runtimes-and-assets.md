# Runtimes & Assets

**Language:** English · [Tiếng Việt](../vi/guides/runtimes-and-assets.md).

The **Runtimes & Assets** page of the [Control Center](editor-ui.md) (Advanced → Runtimes & Assets, or the *Runtimes & Assets* card
on Overview) shows what the [`execute`](../reference/eval.md) tool runs on and what CodeMCP downloaded for it. It reports only what the
workspace host's Asset Manager and Eval manager say; a fact the host did not send is shown as unknown, and while the workspace
host is not connected the page says so instead of showing the last thing it knew. The page updates while it is open.

## What the page shows

| Section | Shows |
| --- | --- |
| Summary and **What is unavailable, and why** | Which runtimes are ready, and one line for everything that is not: platform not supported, runtime missing or turned off, workspace not trusted, no active workspace. Also the host's platform and, in a remote window, the remote kind (WSL, SSH, container) |
| JavaScript and TypeScript (Bun) | Status, release channel, the installed release tag and version, size, when it was installed and last checked, the **last known good** version kept for roll back, the download's phase, bytes and speed while it runs, and the verification (below). Warnings for offline, GitHub's rate limit (with when to retry), a failed install (with its code) and an unsupported platform |
| Browser (Camoufox) | The Camoufox program the browser tools run on: status, the pinned release, its real installed size, the build for this machine, the last known good version, and measured download and unpacking progress. Before it is installed, how large it is. Warnings for offline, GitHub's rate limit, a failed install and a platform it has no build for |
| Python | Version and where it was found (your setting, the active environment, the project's virtual environment or the system Python), never a path. When none is usable: why, and that CodeMCP never installs Python |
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
| Roll back… | Makes the previous (last known good) version the active one | yes |
| Clean up… | Deletes versions that are neither active nor previous | yes |
| Cancel download | Stops a running download; what was installed is untouched | no |
| Stop… / Reset… (a kernel) | Ends the kernel and its processes, or restarts it with empty variables | yes |

A button that cannot be used stays visible with the reason next to it (for example *The Installed only channel never downloads*).
The page never runs anything by itself: each button maps to an extension command, asks in a Quick Pick where the table says so, and
the workspace host checks the request again against its live state before doing anything. A stale or forged id is refused.
The same commands are in the Command Palette (**CodeMCP: Retry Runtime Download**, **Reinstall Runtime…**, **Roll Back
Runtime…**, **Clean Up Old Runtime Versions…**, **Cancel Runtime Download**).

Running downloads are also **operations**: they appear on the Operations page (kind *Program download*), can be stopped there, and
never block *Deactivate*, because a download belongs to CodeMCP, not to a workspace. Stopping reports *confirmed* only after the
download has actually ended.

## Settings

| Setting | Default | Effect |
| --- | --- | --- |
| `codemcp.eval.bun.enabled` | `true` | Allow JavaScript and TypeScript in eval. Off stops Bun kernels and any Bun download; a Bun cell then fails with the reason |
| `codemcp.eval.bun.releaseChannel` | `latest` | `latest` follows the newest official release; `pinned` installs exactly `codemcp.eval.bun.version`; `installed` never downloads |
| `codemcp.eval.bun.version` | empty | The exact release for the pinned channel: `1.2.3`, `v1.2.3` or `bun-v1.2.3` |
| `codemcp.eval.python.enabled` | `true` | Allow Python in eval. Off stops Python kernels |
| `codemcp.eval.python.interpreter` | empty | Full path of the Python program to use; empty finds one automatically. It is the only candidate when set |
| `codemcp.assets.autoDownload` | `true` | Download programs in the background after startup. Off keeps CodeMCP offline; **Retry** and **Reinstall** still download because you asked |
| `codemcp.assets.updateCheckIntervalHours` | `24` | How long a looked-up latest release is trusted before GitHub is asked again |
| `codemcp.assets.maxCacheSizeMB` | `600` | Older downloaded versions beyond this size are removed; the active and the previous one are kept |

All of them apply right away, without reloading the window: the runtimes are probed again, a changed channel or version installs
in the background (unless automatic downloads are off), and a runtime that was turned off has its kernels stopped. A value that is
not valid is ignored, the page says which and why, and the previous valid choice stays.

## The Camoufox browser

Camoufox is a separate, large download (about 0.3 to 0.7 GB depending on the platform, up to 1.3 GB on disk once unpacked), kept in its own private storage in the extension's global storage and never in the VSIX or your project. It is owned by the same extension host that runs the gateway, apart from the Bun manager, and uses the same checks: the release is pinned (`v152.0.4-beta.30`), only GitHub's published SHA-256 is accepted, the archive is unpacked only if every entry is a plain file or directory inside the install (no links, no escapes, size and count limits), the program must report the release version before it is used, and the previous install is kept so **Roll back…** works. A download that drops continues from where it stopped; **Cancel download** removes what was fetched. Builds exist for Windows x64, Linux x64 and arm64 (glibc), and macOS x64 and arm64; on any other system the page says so and nothing is downloaded. Background installation follows `codemcp.assets.autoDownload`; with it off, **Retry** installs on demand. Once an install is ready the gateway is told where the program is; if it is removed, the gateway is told it is gone.

## Good to know

- **Bun is a supply-chain decision.** It is downloaded from the official `oven-sh/bun` GitHub release into the extension's private
  storage on the host that runs it, never into your project and never inside the VSIX. Turn `codemcp.eval.bun.enabled` or
  `codemcp.assets.autoDownload` off to avoid it.
- **`execute` runs arbitrary code with your permissions.** It is not a sandbox. See [Eval](../reference/eval.md#trust-this-is-arbitrary-code-execution).
- **Python is optional** and never installed by CodeMCP.
- **Packages.** Installing project packages from a cell (`pip`, `bun add`) runs their install code as you.
- **Remote windows.** In WSL, SSH and dev containers the programs run on the remote machine, so a Linux Bun is downloaded there; the
  page describes that host.
- **Offline.** An installed version keeps working. A missing one is not downloaded until you are online and use *Retry* (or turn
  automatic downloads on).
