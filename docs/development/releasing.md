# Releasing CodeMCP for VS Code

**Language:** English · [Tiếng Việt](../vi/development/releasing.md).

CodeMCP for Microsoft Visual Studio Code uses one extension identity: `mewisme.codemcp`. The `vscode` branch is independent of the unrelated `main` product. **Never use unsuffixed tags or change `main` when releasing this extension.**

## Version and tag policy

| Release concept | Initial bootstrap | Later example |
| --- | --- | --- |
| Git tag and GitHub Release | `v0.1.0-vsc` | `v1.0.0-vsc` |
| Extension/Rust/TypeScript version | `0.1.0` | `1.0.0` |
| Extension ID | `mewisme.codemcp` | `mewisme.codemcp` |
| Workflow file | `.github/workflows/release.yml` | Same file |

The `-vsc` suffix **belongs to Git tags and GitHub Releases only**. It does not belong in any `package.json` version, `Cargo.toml` version, or VSIX manifest. A public pre-release is a different concept; no automatic prerelease mode is configured.

## Workflow

`.github/workflows/release.yml` handles both marketplaces and GitHub Releases. It runs **only** on a pushed `vX.Y.Z-vsc` tag. It rejects a tag if its commit is not reachable from `origin/vscode`, if project versions disagree, if the release notes are still marked unreleased, or if the exact commit has no successful `vscode-ci` push run (or a nearest green ancestor differing only in paths that `vscode-ci` ignores: `CHANGELOG.md`, community files, `.github` issue templates and `CODEOWNERS`). Existing release blockers must be signed off by the owner; passing CI alone does not waive them.

The workflow builds and smoke-tests the supported `win32-x64`, `linux-x64` and `darwin-arm64` packages in separate OS runners (lint, typecheck and the test suites are not repeated: preflight requires them green in `vscode-ci` at the tagged commit), aggregates the artifacts, reruns VSIX and release-set verification, then generates `SHA256SUMS.txt`, `SBOM.cdx.json`, `release-manifest.json` and `RELEASE_NOTES.md`. A protected `marketplace-production` GitHub Environment gates publication. The environment MUST have a reviewer and an explicit environment variable `CODEMCP_RELEASE_ENABLED=true`; otherwise publication aborts.

The publish job uploads the SAME verified VSIX files to both registries. If both publish commands succeed, the GitHub Release contains the Windows and Linux VSIX files, checksums, SBOM and release manifest. If either marketplace fails, the workflow fails and does NOT publish a successful GitHub Release. Because publication spans independent registries, partial success is possible; reconcile each target before re-running.

No publish or public tag has been created merely by adding the workflow.

## First release: `v0.1.0-vsc`

Microsoft Visual Studio Marketplace uses OIDC from the FIRST version. Open VSX needs a one-time access token for its first active extension version; its trusted-publisher enrollment only works after that.

1. Verify that you own publisher ID `mewisme` at https://marketplace.visualstudio.com/manage.
2. On that publisher's **Trusted Publishing** page, create a policy with repository owner `mewisme`, repository `codemcp`, workflow `release.yml`, environment `marketplace-production`. The workflow filename must match exactly. For private repositories, exchange a token within 48 hours of policy creation.
3. At https://open-vsx.org sign in with Eclipse credentials, sign the Publisher Agreement, establish/verify the `mewisme` namespace, and make a temporary Open VSX access token.
4. In GitHub repository **Settings > Environments**, create `marketplace-production`, add required reviewers, limit deployment refs to the intended signed-off tags, add `CODEMCP_RELEASE_ENABLED=true` as an environment variable and `OVSX_BOOTSTRAP_PAT` as an environment **secret**. Never commit or print it. Note that environment reviewer availability depends on repository/plan settings.
5. On `vscode`, finish the release gates: prior security audit blockers, changelog heading `## 0.1.0` no longer marked `unreleased`, docs/listing/compatibility, `pnpm versions:check`, and exact-SHA green `vscode-ci`.
6. Push the fully reviewed commit; wait until `vscode-ci` for THAT commit passes, then create and push an annotated `v0.1.0-vsc` tag pointing at it. The protected environment requires approval before upload.

Commands below are one line each (PowerShell-compatible):

```powershell
git switch vscode
git tag -a v0.1.0-vsc -m "Release v0.1.0-vsc"
git push origin v0.1.0-vsc
```

After both stores display the first version and GitHub assets match, configure Open VSX trusted publishing and **revoke/delete `OVSX_BOOTSTRAP_PAT`**.

## All later releases: both stores use OIDC

Under Open VSX **Settings > Trusted Publishers**, register the `mewisme/codemcp` repository, workflow `release.yml` and GitHub Environment `marketplace-production`. This must match the workflow identity; the verified namespace must own the extension. For a private repository, Open VSX may require a temporary registration code in `OVSX_REGISTRATION_CODE` on the first trusted exchange; follow the registry's registration instructions. Never retain permanent tokens.

The workflow then uses:
- Microsoft: `pnpm exec vsce publish --oidc --packagePath <prebuilt VSIX files>`.
- Open VSX: `ovsx publish <prebuilt VSIX> --trusted-publishing` (once per target).

OIDC in the GitHub Action job requires `permissions: id-token: write`. Both publisher policies must list **the exact file `release.yml`** and **the exact Environment `marketplace-production`**. The action authenticates automatically; do not manually create or paste an OIDC token.

For a later version, synchronize the package versions first, add `extensions/codemcp/releases/<version>.json` (the What's New notes in English and Vietnamese, plus any actions; import it in `src/releases.ts`), review and finalize its changelog entry, push the commit and verify CI, then tag:

```powershell
pnpm versions:set 1.0.0
pnpm versions:check
git tag -a v1.0.0-vsc -m "Release v1.0.0-vsc"
git push origin v1.0.0-vsc
```

The `versions:set` command modifies files; commit those changes and obtain a green CI run before creating the tag. The commands above are examples, not an instruction to publish immediately.

The release preflight looks for a successful `vscode-ci` push run of the tagged commit. A run that only went green after a rerun of cancelled or failed jobs can be missing from that list for a while (macOS runner capacity causes such cancellations); if the preflight reports files changed since an older green commit, wait until the run is listed or push a new commit and use its first-attempt run. The preflight fails before anything is uploaded, so the tag may then be recreated as described below.

## Failure recovery

- Never delete or move a tag once ANY registry or the GitHub Release has the version. Only when the run failed before the first upload and both registries and the Releases page are verified empty for that version may the tag be recreated on a fixed commit (the bootstrap steps depend on the exact tag `v0.1.0-vsc`).
- Never rerun publication by moving a tag that already published. Do not republish different VSIX bytes under the same version.
- If Microsoft succeeded but Open VSX did not, or vice versa, record the exact target/platform state and reconcile in a controlled workflow. The current workflow deliberately fails rather than pretending a multi-marketplace publish is atomic.
- `--skip-duplicate` is not used as a blanket recovery: skipping an existing version without checking its bytes could conceal a mismatch.
- If a release needs correction, publish a new patch version with a new `-vsc` tag.

## Local checks (no publication)

```powershell
pnpm install --frozen-lockfile
pnpm versions:check
pnpm build
pnpm package
pnpm verify:vsix
node scripts/verify-release-set.mjs dist-vsix win32-x64
```

`verify-release-set` defaults to requiring BOTH Windows and Linux VSIX artifacts for real release consolidation. The Windows-only invocation above is for local validation, not a publish approval. Linux and all non-Windows tests run in GitHub CI only; do not rely on local WSL. `CHANGELOG.md` currently marks `0.1.0` unreleased, so the release workflow will correctly refuse `v0.1.0-vsc` until release notes are finalized.

**Important:** because this repository's default branch is unrelated `main`, a `workflow_dispatch` trigger would require the workflow to exist on the default branch. To avoid modifying the other product, `release.yml` is tag-triggered only. Dry validation is through local commands and the existing branch CI.

## References

- Microsoft Trusted Publishing: https://code.visualstudio.com/api/working-with-extensions/publishing-extension
- Publisher management: https://marketplace.visualstudio.com/manage
- Open VSX account and publishing: https://open-vsx.org and https://github.com/eclipse-openvsx/openvsx/blob/main/cli/README.md
- GitHub Environment protection: https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments
