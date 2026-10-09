# CLI resolver integration acceptance

The resolver remains one read-only MCP tool backed by the public Cobra
catalog; it is not an alternate CLI implementation.

## Verified contracts

- 331 public paths: 253 canonical/accepted operation paths, 75 namespaces
  including root, 3 presentation nodes, with 38 public top-level commands.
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

## Terminal regression results

The repository's test-config-isolation rule was applied via
`CM_CONFIG_DIR` in a temporary `.cm/tmp` directory.

| Gate | Result |
| --- | --- |
| CLI, commandcatalog, capability, tools, MCP, config, app | PASS |
| Application architecture ownership map | PASS |
| Deterministic generated CLI catalog drift check | PASS |
| Windows amd64 cross-build | PASS |
| Linux arm64 cross-build | PASS |
| macOS arm64 cross-build | PASS |
| Full `go test ./...` | PARTIAL — unrelated frontend integration failures |

The full Go suite found failing
`internal/interface/web.TestBrowserProductionFetchesStayBehindCanonicalTransportOwner`
due to direct fetches in current Desktop canvas components and browser
utilities, and
`internal/productadapter.TestGeneratedBrowserPresentationContractIsCurrent`
because Desktop's generated browser presentation contract is stale.
Those Desktop paths are being changed concurrently and are outside the
CLI resolver; the CLI catalog tests themselves pass. These failures
must be resolved by their frontend owner before treating the **entire**
repository as green.

## Known limitations

- The catalog describes all public command syntax, but not all runtime Go
  validators can be statically analyzed. Of 256 runnable paths, 245 contain
  opaque Args validators and only five have reviewed static positional
  arity contracts.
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
