# Ponytail Help

Display this reference card when invoked. One-shot, do NOT change mode,
write flag files, or persist anything.

## Levels

| Level | Trigger | What change |
|-------|---------|-------------|
| **Lite** | `/ponytail lite` | Build what was asked, name the smaller option in one line. |
| **Full** | `/ponytail` | The smallest complete change, a check where the logic needs one, and a reply that names what was skipped and any risk. Default. |
| **Ultra** | `/ponytail ultra` | Also questions the request and pushes back before building. |

Level sticks until changed or session end.

## Skills

| Skill | Trigger | What it does |
|-------|---------|--------------|
| **ponytail** | `/ponytail` | Lazy mode itself: least new code, clear replies that name skipped work and risks. |
| **ponytail-review** | `/ponytail-review` | Quality review of a diff: bugs, security, load, missing tests, speed, what to cut. Each finding says what goes wrong and how to fix it. |
| **ponytail-audit** | `/ponytail-audit` | The same quality review for the whole repo, ranked. |
| **ponytail-debt** | `/ponytail-debt` | Harvest `shortcut:` comments into a tracked ledger. |
| **ponytail-gain** | `/ponytail-gain` | Measured-impact scoreboard: less code, less cost, more speed. |
| **ponytail-help** | `/ponytail-help` | This card. |

CodeMCP accepts `/ponytail-*` and `$ponytail:ponytail-*` command forms through its native `ponytail_turn` controller. The one-shot commands return instructions for the host agent to execute; they do not modify the active coding mode.

## Deactivate

Say "stop ponytail" or "normal mode". Resume anytime with `/ponytail`.
`/ponytail off` also works.

## Configure CodeMCP

Ponytail is embedded in CodeMCP; no separate plugin installer, `PONYTAIL_DEFAULT_MODE`, or Ponytail-specific config store is needed. The canonical settings are `integrations.ponytail.active` (whether guidance starts enabled) and `integrations.ponytail.mode` (`lite`, `full`, or `ultra`). Change these through CodeMCP Settings or its configuration CLI/API. Turning off the default does not prevent a user from explicitly enabling Ponytail in a session.

The `ponytail_turn` tool exposes `turn`, read-only `status` and explicit `refresh` actions. Mode changes apply to the trusted controller and workspace, not to other conversations in that workspace. One-shot reports do not change the coding mode.

## Upstream-only features

The Claude Code prompt band, board, historical transcript import and `/ponytail band ...` commands are not implemented by the CodeMCP Ponytail controller. Do not claim these features or token/cost metrics are available without a separate native integration.

## More

Full docs + examples: https://github.com/DietrichGebert/ponytail
