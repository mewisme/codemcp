# Desktop management capability coverage contract

This contract accompanies the [24-domain source inventory](cross-client-management-source-inventory.md). The checked-in machine-readable report is `internal/capability/desktop_coverage.generated.json`. It is generated from the canonical Go `capability.All()` registry, the Desktop surface lifecycle, canonical owner assignments, and the source-reviewed Desktop/native entry-point inventory in `desktop_coverage.go`.

## Baseline and interpretation

| Classification | Count | Meaning |
| --- | ---: | --- |
| Go management and protocol operations | 255 | Every canonical Go capability has exactly one source-derived coverage row. |
| Desktop human-operator/reviewer gaps | 173 | Target screen is aspirational, **not** a claim of a working typed Desktop workflow. |
| Agent/protocol-only or guarded Desktop exemptions | 82 | These are not automatically authorized Desktop controls. |
| Native lifecycle/host entry points | 6 | Tracked separately from Go operations; no duplicate canonical Go service owner. |
| Desktop boundary entry points | 9 | Source-identified route, settings, titlebar, command, deep-link, menu and invocation contracts remain explicit gaps until proven. |

The report binds ID, Go owner (or explicit unresolved internal-only owner), resource kind, source audience, authorization, operation kind, risk, confirmation, effects, CLI/MCP mapping, Desktop surface contract, intended route and visibility mode. It also requires explicit scope, availability, schema, precondition, progress and test fields. Unverified fields are declared **unverified**, never guessed. A `gap` is allowed at this stage; a `live` row requires concrete typed input/output, scope, availability, guard, operation progress, navigable route and test evidence. Settings remain Desktop-local at `/settings`; all Go runtime configuration targets `/runtime`. Developer Mode changes presentation only, not Go authorization.

The report deliberately does **not** make the Go `SurfaceDesktop` active, create a second operation owner, or count generic Advanced JSON / CLI / MCP reachability as a first-class Desktop control. Agent-only rule/memory/plan tools are classified internal until a distinct human-authorized canonical Go operation exists. `config.uninit` is not conflated with uninstall. Native availability on a machine without a verified `cm` binary does not imply production bootstrap, which belongs to the installation/resource distribution successor.

## Generation and CI

- Run `go run ./cmd/desktopcoverage -check` to compare canonical source with the checked-in review snapshot.
- After intentionally reviewing new or changed capabilities, their audience/authorization/risk/confirmation/effects and Desktop scope, run `go run ./cmd/desktopcoverage -write` and review the resulting diff before committing.
- `make check-generated` runs the strict Desktop snapshot check alongside existing Go command/presentation catalog checks, and is already included in CI security/generated verification.
- `go test ./internal/capability` includes negative tests for fake live rows, unauthorized promotion of agent-only operations, settings boundary violations, developer entry-point reclassification, unknown/removed IDs, duplicate IDs, permission, confirmation, risk, owner and effects drift.
- Existing application/capability, TUI, CLI and Telegram tests continue to enforce their own distinct production surface reachability. Later Desktop phases must replace individual gap evidence with actual typed adapters, native/Go boundary tests and route/mode tests before turning on strict zero-gap enforcement.

This is a **classification gate**, not the final product parity gate. Phase 21 must require zero applicable human Desktop gaps and production-reachable typed workflows before changing the canonical Desktop surface lifecycle.
