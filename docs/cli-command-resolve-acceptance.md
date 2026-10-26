# CLI resolver integration acceptance

The resolver remains one read-only MCP tool backed by the public Cobra
catalog; it is not an alternate CLI implementation.

## Verified contracts

- Public Cobra paths are classified as canonical/accepted operation paths,
  namespaces (including root), or presentation nodes. Current totals must be
  taken from a newly regenerated manifest after any CLI redesign.
- Aliases and inherited flag metadata compared against Cobra; generator
  output is byte-stable and checked by `make check-cli-catalog`.
- All six `cli_command_resolve` modes are available within one MCP schema.
  Foreign translation is intentionally *narrow* and classified as partial.
- Canonical capability owner, risk, authorization, confirmation and scoped
  settings remain sourced from the owning registries.
- Hidden commands, credential literals, untrusted shell syntax and direct
  execution are excluded; MCP profile exposure is tested for base, OpenAI
  and filtered profiles.
- Opaque Args and runtime-only validations are reported as unknown or
  requiring runtime validation, never as universally supported.

## Previous acceptance regression results

These results describe the earlier resolver acceptance run, not the current
CLI redesign. The repository's test-config-isolation rule was applied via
`CM_CONFIG_DIR` in a temporary `.cm/tmp` directory.

| Gate | Result |
| --- | --- |
| CLI, commandcatalog, capability, tools, MCP, config, app | PASS |
| Application architecture ownership map | PASS |
| Deterministic generated CLI catalog drift check | PASS |
| Windows amd64 cross-build | PASS |
| Linux arm64 cross-build | PASS |
| macOS arm64 cross-build | PASS |
| Full `go test ./...` | PASS on final Admin-retirement regression (6,159 Go tests) |

The original acceptance run found two failures in the retired Browser Admin
frontend's ownership and generated presentation tests. These checks were
replaced by retained Telegram Mini App transport and build-boundary guards
when the Browser Admin frontend was removed. The current isolated Go
regression passes, but that does not establish native Desktop installation
or end-to-end browser-account compatibility.

## Known limitations

- The catalog describes public command syntax, but not all runtime Go
  validators can be statically analyzed. Opaque Args validators and
  unreviewed positional contracts remain explicitly runtime-dependent.
- Semantic search is evidence-based lexical matching, not general NLP.
  Vietnamese support is limited to a conservative term glossary.
- Third-party CLI translation does not certify provider equivalence.
  Reviewed Claude MCP/config source syntax is only an example; unknown
  commands, flags and runtime semantics remain explicitly unsupported.
- `validate` does not grant execution rights, perform network checks,
  confirm security-sensitive operations or access live workspace state.

Maintenance: update the owning Cobra tree, regenerate the catalog using
`go run ./internal/cli/cmd/cataloggen -output internal/commandcatalog/manifest.gen.json.gz`,
then run `make check-cli-catalog` and the targeted integration tests.
See `docs/cli-command-resolve.md` for examples and the contract document
`docs/cli-command-catalog.md` for versioning.
