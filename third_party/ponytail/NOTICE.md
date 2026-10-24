# Ponytail attribution

The built-in Ponytail integration in CodeMCP is derived from Dietrich Gebert's Ponytail project:

- Source: https://github.com/DietrichGebert/ponytail
- Upstream release: `v5.3.2` (October 16, 2026).
- Source revision: `09c434ab73ca43761c5d8b0c5d341926c2fba710` (the six instruction files are unchanged from `v5.3.2`).
- Derived material: the instruction bodies of `skills/ponytail/SKILL.md`, `skills/ponytail-review/SKILL.md`, `skills/ponytail-audit/SKILL.md`, `skills/ponytail-debt/SKILL.md`, `skills/ponytail-gain/SKILL.md`, and `skills/ponytail-help/SKILL.md`. Skill frontmatter is omitted; CodeMCP embeds the Markdown instruction bodies. The embedded help text is adapted to CodeMCP's native configuration and supported commands.
- Scope of this port: rules, report instructions, and CodeMCP's native mode/controller adapters. Upstream Claude Code hooks, band, board, historical transcript importer, and benchmark collection are not included.

The upstream project is licensed under the MIT License. See `LICENSE` in this directory.
