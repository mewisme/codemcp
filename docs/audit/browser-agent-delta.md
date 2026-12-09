# Browser-agent re-architecture: baseline audit, spikes and gap register

Baseline: `82cb5c7f4e3a593cd05da1718fdb41e8e4869843` (clean tree, branch `vscode`). The pinned CI run
(`vscode-ci` 48217417158) failed on all three platforms; the audit job passed.

## Baseline CI failures (read from the run logs)
| Platform | Failure | Cause identified | Planned fix |
| --- | --- | --- | --- |
| Windows | `gitops.test.ts`: first test times out at 5 s, nine more fail with `EBUSY` on `rmdir` of the temp repo | The timed-out test leaves `git` children running in the repo, so cleanup and the next tests collide; each apply spawns dozens of `git` processes, which is slow on the runner | reduce `git` spawns in the commit path and make the fixture teardown wait for the owner of the repo (not a longer timeout alone) |
| macOS | `process_backend.rs: cancel_and_timeout_kill_the_whole_process_tree` `assertion failed: alive(pid)` | the CLI process backend test races its own child; the CLI backend is removed by the new agent model | remove the CLI test with the backend, keep tree-kill coverage in the process supervisor tests |
| Ubuntu | all tests pass, then `Worker exited unexpectedly with signal SIGBUS` while running `native-real.test.ts` | a native module that is mapped by one worker while another file replaces or truncates it | find the writer of the `.node` file in the tests and stop sharing it |

## Spikes
| Spike | Result | Evidence |
| --- | --- | --- |
| Single-extension topology | One id runs in exactly one host per window; `extensionKind` is only an order | `evidence/topology-spike.md`; ADR-0029 |
| Integrated Browser via `editor-browser` | VS Code 1.147.0 to Insiders: works without proposed APIs. 1.100.0: refused (ADR-0034 sets the baseline) | `evidence/integrated-browser-spike.txt`; ADR-0030 |
| Embedded Chromium renderer | Excluded (recorded NO-GO), not prototyped | `EMBEDDED_BROWSER_FEASIBILITY` (owner document) |
| External CDP detection | Baseline picks the first Chrome/Edge it finds and does not probe; discovery and probing are new work | `crates/browser/src/detect.rs` |
| Provider terms | Both providers forbid unattended automation; user-mediated flows only | `docs/provider-terms.md`; ADR-0032 |

## Gap register (all closed in this change set except where `evidence-matrix.md` says otherwise)
| Gap | Phase |
| --- | --- |
| two extensions, `extensionPack`, command bridge | AC-01 |
| browser dispatch bypasses the coordinator operation journal; single hard-coded executable | AC-02, AC-03, AC-04 |
| no provider registry, profiles or auth state | AC-05 |
| no provider adapter grading; agent backend is `codex exec` | AC-06, AC-07 |
| Settings and views for browser and providers | AC-08 |
| plan content not immutable at apply; edit containment is prefix-based; `save()` unchecked; index races; test evidence not bound to source | AC-09 |
| docs and version coherence for one extension | AC-10 |
