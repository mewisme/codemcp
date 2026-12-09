# Extension host topology spike

Harness: `spikes/topology` (`make.mjs` generates four tiny extensions, `run-wsl.mjs` installs them into the WSL server of an official
Visual Studio Code download and opens a Remote - WSL window; each extension records where it activated). Measured on VS Code
1.149.1 (Stable), Windows 11 x64 UI host, Debian 13 (linux-x64) WSL workspace host. An earlier measurement on a VS Code fork
gave the same result for the first three rows and was dropped when forks left the product scope.

| Variant (extensionKind) | Installed in WSL server only | Same id also loaded in the local host (`--extensionDevelopmentPath`) |
| --- | --- | --- |
| `["workspace","ui"]` | activated once, in the **WSL** host (Workspace) | activated once, in the **local** host (UI); the WSL copy did not run |
| `["ui","workspace"]` | activated once, in the **WSL** host (the UI preference could not be honoured) | activated once, in the **local** host; the WSL copy did not run |
| `["ui"]` | did not activate anywhere | activated once, in the local host |
| `["workspace"]` | activated once, in the WSL host | did not activate anywhere (the local copy cannot run in the UI host and the installed WSL copy did not run either) |

Conclusion: an extension id runs in exactly one host per window. Listing both kinds only changes the preference order. A
single extension therefore cannot hold a local gateway and a remote workspace runtime at the same time.
