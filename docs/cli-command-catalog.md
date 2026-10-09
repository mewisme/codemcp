# Machine-readable CLI command catalog contract

The public `cm` command tree is defined by Cobra in `internal/cli`. A
read-only catalog can describe the tree for other CodeMCP services without
executing commands or allowing those services to import the CLI runtime.

## Dependency and ownership boundaries

```text
internal/capability ────────────────┐
                                    v
internal/cli (Cobra producer) -> internal/commandcatalog (DTO + verifier)
                                       ^
                                       |
                           internal/tools (MCP consumer)
```

`internal/cli` also imports `internal/app`, which imports `internal/tools`.
Therefore the tools package **must never import the CLI package**: that would
create a cycle. The Cobra-owned exporter is responsible for creating a
deterministic generated/embedded manifest, which tools will load through the
neutral `internal/commandcatalog` package. That package can depend on the
canonical `internal/capability` types but has no dependency on Cobra, app,
tools, or the runtime. No process, config, workspace, tool, or network service
is instantiated while reading a descriptor.

This is a descriptor, not a second mutable syntax source. Updating a command
means editing its Cobra owner and regenerating the projection; generated
metadata must not become a new command registration system.

## Version, source, and identity

`commandcatalog.Manifest` carries `version=1`, `source`, sorted `commands`,
and `digest`. Source identifies the authority (kind `cobra`, producer path,
optional build revision). The digest is SHA-256 over canonical JSON with the
digest field empty, prefixed `sha256:`. Stable ordering applies to commands,
aliases, flags, scoped settings, enumerations, constraints, and MCP tool-name
references. Positionals and illustrative examples retain their meaningful
author-defined sequence. There is no timestamp, host-dependent environment
value, Go pointer, executable hook, or command handler in the format.

CLI command IDs are **canonical command paths**. The root ID is `<root>`;
other records have a parent and terminal command name. A command's alias
tokens belong to that command and do not become new IDs. An operation reference
holds the canonical `capability.ID`, which can belong to multiple CLI paths.
The operation may reference MCP tool names, but those names are separate
identities whose presence in the descriptor does not establish availability or
authorization.

The `Seal` constructor deep-copies, sorts, validates, and hashes an input
projection; `Verify` rejects unsupported versions, missing/changed digests,
invalid identities or missing metadata. `Open` creates an immutable index
with canonical-path lookup, operation-ID lookup and bounded namespace listings.
List pages cap at 100 entries; offsets must be nonnegative. Returned command
records are independent copies of indexed data.

## Descriptor structure

| Contract | Contents |
| --- | --- |
| `Command` | Identity, canonical path, parent, alias tokens, help, examples, source-derived semantic terms, class, visibility, runnable status, deprecation and presentation role |
| `Argument` / `Arity` | Indexed positional name, optional/variadic, known/unknown range and validator evidence |
| `Flag` | Name, shorthand, pflag type, local/persistent/inherited scope and origin, required/hidden/deprecated/sensitive, default, allowed values and validation |
| `Constraint` | Declarative required-together/mutual exclusion/implication/conditional restriction with validation evidence |
| `ScopedSetting` | Canonical config field key, section, kind, owner, domain, enum options, readable/writable, virtual/derived/value-role flags, sensitive state, and safe default |
| `OperationRef` | Canonical `capability` ID, accepted path, owner, audience, kind, risk, authorization, confirmation, effects, MCP tool references |
| `Validation` | `static`, `unknown`, or `requires_runtime_validation`, with mandatory reason for non-static cases |
| `Value` | `known` literal, `unknown`, `dynamic`, or `redacted` with mandatory reason for nonliteral cases |

A known empty-string flag default is valid only if it is explicitly
`state=known`; omission never silently means known empty or false. Environment
overrides, provider discovery and live workspace-dependent values are dynamic.
Arbitrary Go `Args` callbacks, completion handlers and checks inside `RunE`
cannot be serialized; annotate those semantics with unknown/runtime status and
an explanation instead of implying successful validation.

Sensitive flag/setting defaults must never contain a known literal. The source
exporter must redact potentially sensitive CLI examples, help text and
configuration previews *before sealing*, and should reject or omit unsupported
source material rather than guessing safe output. A digest proves integrity,
not confidentiality; the renderer remains responsible for permission-filtered
projection. Hidden internal commands are rejected from the public catalog.

## Source-driven generation and embedded catalog

`internal/cli/command_catalog_export.go` traverses a newly constructed Cobra
tree and exports every visible command, aliases, help fields, positional hints,
and effective flags. It combines local nonpersistent, persistent and inherited
pflag definitions, preserving flag type, origin, default, no-option default,
required annotation, and presence of completion callbacks. All callback
implementations remain opaque; they are never invoked during export.

To regenerate the committed manifest from the repository root:

```sh
go run ./internal/cli/cmd/cataloggen -output internal/commandcatalog/manifest.gen.json.gz
```

The manifest is gzip-compressed JSON with a deterministic gzip header and
canonical JSON digest. Compression keeps the embedded artifact small despite
repeated inherited-flag metadata. `commandcatalog.Embedded()` decompresses,
decodes, and verifies it; consumers receive an immutable descriptor, not the
live Cobra tree.

The generated manifest also records `source.args_source_digest`, a
deterministic hash of Go AST expressions declaring Cobra `Args` validators
and static Cobra positional-arity constructors. This catches changes such as
`cobra.ExactArgs(1)` to `cobra.ExactArgs(2)`, even when both callbacks
remain opaque at runtime. The generator and Go tests read source files; the
production descriptor reader and CLI exporter never do. Arbitrary indirect
application validation remains runtime-dependent.

`internal/cli/command_catalog_export_test.go` compares generated JSON against
the Cobra-derived manifest and verifies public-node parity, callback nonexecution
and flag metadata. Unavailable semantic validators are explicitly unknown or
require runtime validation.

## Canonical capability and scoped-config semantics

Each runnable operation resolves its `cm.operation_id` against
`capability.Lookup`. The exported record includes the authoritative canonical
CLI path and whether this is an accepted alternate path, canonical owner,
operation kind, audience, authorization, mutation risk, confirmation policy,
semantic effects and declared MCP tool names. Declared MCP tools are not a
list of *currently exposed* tools; effective MCP profile and tool
authorization remain separate. Accepted command paths can map to the same
operation ID (notably scoped settings backed by `config.set`). Namespace
commands have no executable operation; `completion`, `config` and `tui`
are explicitly classified as presentation commands.

`cm.scoped_settings` annotations are joined to `config.Settings()` by
canonical field key. The resulting `ScopedSetting` records are **config field
metadata**, never pflags, command options or an alternate configuration
registry. Field section, type, owner, domain, value role, enum options and
read/write/virtual/derived attributes come from `config.FieldSpec`. Unknown
keys and references to internal-only fields cause generation to fail.

Safe, static defaults for ordinary fields use `config.Default()` and
`config.RawValue` only; this never reads a user's configuration. Resource
selectors and other virtual/derived fields explicitly report `dynamic`.
Credentials and masked-preview fields report `redacted` with no literal.
Defaults that cannot be obtained statically report `unknown`, not empty or
false. Metadata does not assert the current user configuration, current
credentials, or runtime readiness.

Semantic search terms are deterministically derived from canonical CLI path,
command name, authored short description, registered aliases and the
canonical operation ID/path; this adds no synthetic aliases or replacement
for existing `run_command` behavior.

The exporter cross-checks these joins in tests against the capability,
operation owner and config registries for every public command. No additional
runtime mutation, capability or configuration authority is introduced.

## Generated catalog drift gates

The ordinary Go test suite and `make check-generated` verify that
`internal/commandcatalog/manifest.gen.json.gz` exactly matches current
Cobra declarations, capability/config registries, flags, aliases, constraints,
and the Args source fingerprint. The dedicated fast check is:

```sh
make check-cli-catalog
```

The CI generated-contract check calls this target automatically. A mismatch
fails the test with the affected command path/metadata field (or Args syntax
fingerprint), plus the regeneration command:

```sh
go run ./internal/cli/cmd/cataloggen -output internal/commandcatalog/manifest.gen.json.gz
```

Mutation fixtures prove that adding, removing, renaming or revealing a command,
changing aliases, flag types/defaults/required annotations, opaque validator
presence or capability IDs either changes the manifest digest or fails export.
The signature tests additionally detect arity changes inside source-declared
validators without invoking the callbacks. There is no dependency on a
running service, a packaged desktop build or an installed `cm` executable.

The embedded loader rejects a compressed payload exceeding 512 KiB or
decoded JSON exceeding 8 MiB. Public catalogs omit hidden command subtrees
and redact sensitive flag defaults and example flag values, including
hyphenated credentials such as `--api-key`.

`commandcatalog.CoverageOf` reports **structural** classification separately
from **semantic** certainty. The current frozen CLI baseline contains
331/331 classified public paths, 256 runnable paths, 245 opaque Args
callbacks, five reviewed static arity contracts and four commands with
recorded declarative constraints. These figures do not mean that all 256
runnable commands have statically verified application semantics: unresolved
runtime and custom validation remains explicitly reported. Neither an
unchanged fingerprint nor a complete tree proves arbitrary opaque handler
behavior.

## Declarative constraints and nonexecuting preflight

`internal/cli/command_catalog_constraints.go` extracts Cobra's required-group,
one-required, and mutually-exclusive flag annotations without invoking
callbacks or handlers. For explicitly reviewed command contracts, it records
supported enums, exact positional arity, and transport-dependent rules:

- `upstream server add`: one server ID, transport `http` or `stdio`,
  `--url` required for HTTP, `--command` required for stdio; auth and
  exposure modes have explicitly reviewed allowed values.
- `upstream server configure`: one server ID and the same enum choices,
  but transport-dependent fields may already exist in stored server state;
  these conditions **require runtime validation** and cannot be rejected
  simply for omitting the flag from an update.
- `llm provider add/configure`: one provider ID, reviewed protocol,
  authentication and discovery enums; required flags remain sourced from
  the Cobra flag annotations.
- `tunnel create`: `cobra.NoArgs`, with required flags obtained from Cobra.
- `logs`: Cobra's mutually exclusive `--all` and `--session` flags.

The review map describes only explicitly audited exceptions. Other public
commands retain `unknown` or `requires_runtime_validation` when an
arbitrary Go `Args` callback or application constraint cannot be safely
classified; 100% syntax-tree coverage does **not** imply 100% statically
provable semantics. Primitive pflag types and reviewed allowed values can be
checked statically, whereas dynamic completion is never treated as an
authoritative enum validator.

`commandcatalog.CheckParsedArguments` accepts a selected descriptor,
already-tokenized flag occurrences and a positional count. It returns one
of `syntax_validated`, `invalid` or
`requires_runtime_validation`, with failures and advisory warnings kept
separate. The helper is **not** a shell parser, command executor, or
authorization check. The CLI argv resolver is responsible for tokenization,
aliases, shorthands and quoting before invoking this helper. Even when
preflight reports `syntax_validated`, application authorization, resource
existence, and runtime semantics must still be checked by their canonical
owners before any real mutation.

## Consumer and rollout constraints

The contract provides only metadata. The MCP resolver uses the embedded
CLI-owned manifest for public command browsing, inspection, keyword-based
search and explanations. A consumer must never use `OperationRef` to execute
a CLI command or bypass canonical authorization/approval policy.

### MCP resolver entrypoint

The backend now registers **one** read-only MCP tool,
`cli_command_resolve`, under the existing `cli` capability domain. It
reads only the verified embedded catalog; it neither parses shell commands
nor invokes Cobra handlers or live runtime/config APIs. The canonical MCP
profile projection controls both discovery and call eligibility.

The tool's `mode` supports `list`, `inspect`, `search` and `explain`. `list` accepts a
canonical/aliased `namespace`, optional `category` (all, namespace,
operation, presentation), `limit` (1–25, default 15) and opaque `cursor`.
Pages are sorted by canonical CLI path and include public-only summaries.
The cursor is bound to the catalog digest and filters; stale or reused
cursors are rejected. All 331 visible paths, including the root namespace,
are navigable through pages.

`inspect` accepts `command` (a command path, optionally prefixed with
`cm`), resolves registered aliases at every path segment, and returns the
complete public command descriptor including safe defaults, scope,
canonical capability security metadata, CLI arguments and constraints.
Input lengths, cursors, page sizes and serialized responses are bounded.
Output uses stable structured status/error codes and explicit provenance.
Unknown commands and hidden internal paths are never resolved.

`search` takes `intent` (not `command`), optionally scoped by a verified
namespace and category, and returns ranked, bounded matches with source
evidence, confidence labels and a query/catalog-bound cursor. Each match
points to an actual public command; no generated flag, permission or
operation ID is inferred. Exact canonical paths and registered aliases rank
above other lexical matches, followed by weighted terms in capability IDs,
help descriptions, flag metadata and scoped settings. Ties are sorted
deterministically; near-equal top matches carry an ambiguity marker. An
unrelated query returns `no_match`, not a fabricated fallback command.

`explain` takes either an exact/aliased `command` path or a search `intent`.
Exact inspection is labeled `exact_command`; a ranked intent match remains
`lexical_candidate`, and a materially ambiguous intent returns
`ambiguous_intent` with alternative paths. Explanations project source-owned
positional arity, required options, constraints, effects, authorization,
confirmation, scoped settings, safe examples, and known runtime-validation
limitations. Listed alternatives are **not** claimed equivalent to the
selected path. No code is executed and no actual runtime readiness or access
approval is inferred.

Search normalizes Unicode and recognizes a small documented set of
Vietnamese vocabulary equivalents for concepts present in the catalog,
such as `liệt kê` → `list`, `cấu hình` → `config`, and `máy chủ` →
`server`. This is **not** a general multilingual natural-language engine:
the agent must reason about returned evidence and ask for clarification
when uncertainty remains. Foreign CLI text is untrusted search text, **not**
evidence of an equivalent CodeMCP command or proof of safe argv mapping.
The `intent` field remains separate from `command`.

`validate` accepts exactly one of `raw_command` (a bounded, conservative
literal `cm` command) or `argv` (pre-tokenized, bounded string array).
It never invokes a shell, command handler, completion callback, runtime
config reader or application mutation. It rejects shell operators,
substitution, unquoted globbing, multiline commands, malformed quotes,
unknown command paths, unsupported flags, and inputs outside the public
catalog. Aliases are resolved to canonical paths; inherited and repeated
flags are included in a nonexecuting pflag-style preflight.

The structured validation result distinguishes `syntax_validated`,
`invalid`, `requires_runtime_validation`, `ambiguous` and
`unsupported`. It includes actionable issues, remaining runtime checks,
canonical argv, and a separately escaped POSIX shell display. A rejected
argument set never receives a partial runnable canonical argv. A
`syntax_validated` result means *only* that known static constraints
passed; it does not establish resource existence, authorization, approval
or semantic correctness. Unsupported syntax is fail-closed.

`translate` accepts bounded foreign `raw_command` or `argv` as untrusted data. A narrow source adapter recognizes reviewed Claude CLI operations (`mcp add`, `mcp list`, `config get`); other source commands return `unsupported_source`. The adapter extracts source intent, then resolves the destination strictly against the current CodeMCP catalog and sends constructed target argv through nonexecuting `validate`. Unmatched source flags, missing operands, differences in config scope/auth and runtime prerequisites remain explicit. Translations are marked `partial` rather than claiming cross-provider equivalence; partial responses never contain runnable target argv if any source options could be lost. No foreign command or target command is executed. Additional source adapters require separate reviews; this is not universal third-party syntax support.

Security boundaries: The resolver is strictly read-only and uses existing
capability authorization and MCP profile filtering. Handlers never spawn
processes, fetch URLs, expand environment variables or grant execution
rights. Hidden internal commands are not projected. A loopback or
metadata-service URL is treated as untrusted text, not fetched or declared
safe. Known credential-bearing argv fields, header values and environment
assignments are masked in returned command suggestions with `[redacted]`.
The foreign adapter masks preserved operands and unsupported source flags;
all responses remain size-bounded. Avoid submitting live secrets in
`raw_command`, even though the tool does not execute the text.

The MCP tool is read-only metadata access even when the inspected command
refers to a destructive canonical operation. The actual command continues
to require its normal authorization, confirmation and environment checks.

Schema version 1 is the initial unreleased contract. A future released
compatibility change requires a deliberate version and migration decision,
while changes within the same unreleased baseline may update v1 directly.

## Verification

`go test ./internal/commandcatalog` checks deterministic hashing, JSON
round trips, schema/version tampering, classification and parent invariants,
unknown/dynamic/redacted defaults, separate operation identities, pagination
and immutable results. Package compilation with the CLI and tools packages
checks for Go import cycles. Catalog generation parity and cross-command
constraint extraction are separately tested against the actual Cobra tree.
