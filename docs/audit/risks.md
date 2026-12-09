# Risk register and unexecuted checks

## Risks

| ID | Risk | Likelihood | Impact | Control |
|---|---|---|---|---|
| R1 | Edit applied against text the caller never saw | high without revisions | data loss | revision-guarded edit transactions (ADR-0020) |
| R2 | Recovered agent keeps authority of the previous attempt | medium | duplicate side effects | attempt fencing (ADR-0018) |
| R3 | Approval reused after the source changed | medium | unreviewed change | approval binds revision and attempt (ADR-0018) |
| R4 | Commit tooling alters the user's index | medium | lost staged work | alternate index and digest check (ADR-0023) |
| R5 | Debug evaluate or memory write on a user session | low | arbitrary effects | adoption required; evaluate needs stricter approval (ADR-0022) |
| R6 | Project `.env` or gateway secrets reach child processes | medium | secret leak | allow-listed environment plus regression test |
| R7 | Child worktree deleted with unmerged work | low | data loss | retention markers (ADR-0024) |
| R8 | Resource URI read across principals or workspaces | medium | disclosure | per-read authorization (ADR-0026) |
| R9 | Tree-sitter grammars bloat the native addon | medium | package size | measure and record; gate languages |
| R11 | Public APIs cannot run other extensions' tests | certain | feature gap | configured commands, documented limitation |
| R12 | Provider terms change or are read differently | medium | policy breach by a feature that automates a chat | no feature automates sending or reading; tasks are person-mediated; terms re-read before any change (`docs/provider-terms.md`) |
| R13 | Live provider pages drift, so a privacy-mode or sign-in check is wrong | high | a message sent in a saved chat, or a false "connected" | checks report only visible facts and say `unknown` otherwise; the person confirms the mode; an ordinary chat needs a recorded second confirmation; selectors are UNVERIFIED on live sites |
| R14b | The gateway and the single active workspace are per host machine | certain | two gateways on one person's machines | documented (ADR-0029); owner decision pending |
| R15 | Integrated Browser exists only in some editors | certain | browser tools Unavailable | reported truthfully, never replaced by another backend; installed browser is an explicit opt-in |
| R16 | A reply pasted from a chat contains instructions | high | prompt injection | replies are untrusted text with `authority: none`; no tool, edit or commit can be triggered by them |

## Schemas

The product is unreleased, so stores and wire shapes change in place with unchanged identifiers and no migrations (ADR-0028).
Development databases from earlier snapshots are recreated.

## Unexecuted checks

Real ChatGPT and Claude logins and chats (UNVERIFIED, human-only), the GitHub CI run at this commit, Remote-SSH, Dev Containers, macOS,
ARM64, Windsurf, VSCodium, VS Code Insiders, the Integrated Browser on Cursor Remote, the real OpenAI service, a real Cloudflare Named
Tunnel, simultaneous VS Code and Cursor windows, editor crash and WSL-stop fault injection, signing and publishing. These remain
`environment_blocked` or `not_run` and are excluded from support claims.

## Baseline

At `3cfef3bd61` the Rust, TypeScript and host suites passed (see `docs/release.md`). The benchmark table is in
`capabilities.md`.
