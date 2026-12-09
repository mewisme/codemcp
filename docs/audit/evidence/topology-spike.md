# Extension host topology spike

Harness: `spikes/topology` (`make.mjs` generates four tiny extensions, `run-wsl.mjs` installs them into the WSL server of a real
Cursor 1.147 and opens a Remote-WSL window; each extension records where it activated). Windows 11 x64 UI host, Debian 13
(linux-x64) WSL workspace host.

| Variant (extensionKind) | Installed in WSL server only | Same id also loaded in the local host |
| --- | --- | --- |
| `["workspace","ui"]` | activated once, in the **WSL** host (Workspace) | activated once, in the **local** host (UI); the WSL copy did not run |
| `["ui","workspace"]` | activated once, in the **WSL** host (the UI preference could not be honoured) | activated once, in the **local** host; the WSL copy did not run |
| `["ui"]` | did not activate anywhere | activated once, in the local host |
| `["workspace"]` | activated once, in the WSL host | activated once in WSL (cannot run locally) |

Conclusion: an extension id runs in exactly one host per window. Listing both kinds only changes the preference order. A
single extension therefore cannot hold a local gateway and a remote workspace runtime at the same time.
