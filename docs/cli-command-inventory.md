# CodeMCP public CLI inventory and introspection boundaries

CodeMCP's public CLI is defined by the Cobra tree assembled in
`internal/cli/root.go`, **not** by the MCP tool registry. CLI commands, MCP
tools, and canonical operations are different concepts: many commands can
target the same operation, and a command need not correspond to an MCP tool.

## Current command tree and inventory generation

The command inventory is checked in `internal/cli/canonical_tree_test.go`.
The source-driven catalog starts at `newRootCommand()`, walks each visible
command recursively, includes the root entry, and excludes any command marked
`Hidden` or descending from a hidden parent. The full inventory and counts
must be read from a **freshly regenerated**
`internal/commandcatalog/manifest.gen.json.gz` after changes to the CLI tree;
earlier count snapshots are not authoritative for the redesigned commands.

Both `cm up`/`down`/`restart` and `cm runtime up`/`down`/`restart` are official
paths to the same runtime operations. The `cm transport` namespace groups
`http`, `cloudflare`, and `openai` management; older `cm http`, `cm auth`,
`cm mcp`, and `cm tunnel` paths remain available. These are separately visible
CLI paths, not evidence of distinct underlying operation IDs.

The explicitly classified presentation commands include `completion`
(shell completion), `config` (help/presentation), and `tui` (alternate UI).
Runnable operation paths resolve through `cm.operation_id` to
`internal/capability`. Accepted alternate paths may share an operation ID.
Inventory tests reject unclassified runnable commands and sibling alias
ambiguity and verify classification, constraints, and hidden boundaries.

Alias counts, local and inherited flag occurrences, positional placeholders,
`Args` callbacks, and completion callbacks count different things. Inherited
flags appear once per consumer; an opaque Go `Args` callback does not supply
a statically serializable argument-validation contract.

## Sources of truth

| Concern | Canonical implementation |
| --- | --- |
| Command tree, local flags, `Use`, `Args`, examples, help | `internal/cli/root.go` and command constructors in `internal/cli/` |
| Short command aliases and help/completion wiring | `internal/commandalias/`, `internal/cli/command_aliases.go`, `command_help_completion.go` |
| Operation bindings and accepted paths | `internal/cli/operation_adapter.go`, `internal/capability/` |
| Scoped settings and config field semantics | `internal/cli/scoped_settings.go`, `internal/config/` |
| Machine-readable MCP tool schemas/effective projection | `internal/tools/`, `internal/mcp/` |
| Read/write authority, input validation and lifecycle policy | `internal/application/` and its domain owners |

The CLI package imports the app package, and the app package imports tools.
An MCP tool cannot import `internal/cli` directly without a dependency cycle.
Any machine-readable projection must preserve Cobra as syntax authority while
using an import-safe, generated and verified descriptor for consumers.

## Visibility, aliases and effective flags

- Internal `_service` and `_desktop` command trees are hidden for host
  lifecycle/bootstrap purposes. The public inventory excludes these and their
  descendants, even when a hidden child has a canonical operation annotation.
  They must not be advertised to agents by a future CLI inspector.
- Aliases are stored on Cobra command nodes and canonicalized by the existing
  alias registry. They are not extra operation IDs or new independent commands.
  Aliases can occur at nested paths; resolving must preserve the canonical
  path and its security classification.
- The root declares six persistent flags: `--config-dir`, `--verbose`,
  `--debug`, `--log-format`, `--color`, `--no-color`. Nested commands
  inherit these unless a local flag shadows one. Effective flags require
  considering `Flags()`, `PersistentFlags()`, and inherited persistent
  flags, not just leaf-local flags.
- The default help command is temporarily created by Cobra and removed from
  the canonical product tree. Help and shell completion callbacks must never
  be executed merely to enumerate command metadata.

## Known semantic gaps to represent explicitly

These are **introspection limitations**, not evidence of invalid CLI
behavior. A resolver must distinguish facts that can be statically read from
constraints requiring a reviewed specification or runtime evaluation.

| Area | Representative example | Static information | Not safely inferred from Cobra syntax alone |
| --- | --- | --- | --- |
| Positional arguments | `upstream server add <id>`, `workspace show <workspace_id>` | `Use` displays placeholders; `Args` callback exists | Generic Go `Args` function cannot be serialized or classified reliably by reflection |
| Required flags | `upstream server add --transport`; `llm provider add --protocol --base-url` | Cobra required-flag annotations | Values and cross-field preconditions enforced by domain services |
| Conditional options | `upstream server add --transport http --url ...` vs. `stdio --command ...` | Flag types and help | Transport-dependent required field, HTTP URL policy, auth/exposure behavior |
| Conflicting flags | `logs --all` vs. `--session` | Cobra mutually exclusive group annotation | Contextual session/workspace existence and default selection |
| Dynamic completions | `logs --session`, `workspace show`, `upstream server configure` | Completion callback registration | Calling completion may inspect mutable workspace/runtime state; never invoke for catalog generation |
| Enum-like flags | LLM provider protocol/auth and model filters | Description and some static completion suggestions | Completion values are not a complete validation contract; live provider availability is dynamic |
| Scoped settings | `transport http enable`, `agent config backend` | `cm.scoped_settings`, `config.Settings()` | Effective resolved config/default depends on environment and scope; secrets cannot be previewed |
| Runtime and security | `cm up`, `agent spawn`, `request approve` | Operation kind, owner, risk, authorization and confirmation metadata | `RunE`, application and approval checks can depend on host/runtime/session state |
| Host integration | `install`, `upgrade`, `tunnel` | Static syntax and semantic owner | Platform availability, installer state, network health, runtime readiness |

Command introspection must **never** execute `Run`/`RunE`,
`PersistentPreRunE`, completion callbacks, shell expansion or a command
provided by a user. If a validation condition cannot be proven statically,
the output should say `requires_runtime_validation`, not `valid`.

## Ownership and compatibility

CLI catalog/command resolution is a read-only metadata concern. It does not
create a new canonical operation registry, MCP tool inventory, authorization
authority, execution service or product management surface. The Desktop
management UI continues to derive operator capability state from the Go
backend; the launcher continues to own platform-specific presentation and
packaging. Managed-agent recovery and retry remain owned by the Go agent
runtime. Existing tool discovery is based on effective MCP schemas, not CLI
paths. Existing `run_command` remains independently available.

## Verification

The focused tests are:

- `TestCanonicalCommandTreeIsFrozen` and
  `TestRunnableCanonicalCommandsAreOperationOrPresentationOnly`;
- `TestCanonicalCommandTreeHasNoSiblingNameOrAliasAmbiguity` and
  `TestCommandAliasesResolveToCanonicalOwner`;
- `TestPublicCLIInventoryBaseline`, `TestPublicCLIConstraintBaseline`,
  and `TestPublicCLICommandMetadataCensusBaseline`.

Regenerate the manifest and run the focused tests using an isolated
`CM_CONFIG_DIR` before publishing new numeric totals. The command tree can
change while other workers edit the CLI. Semantic constraint coverage is
tracked separately from structural coverage.
