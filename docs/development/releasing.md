# Releasing CodeMCP for VS Code

**Language:** English · [Tiếng Việt](../vi/development/releasing.md).

CodeMCP for Microsoft Visual Studio Code uses one extension identity: `mewisme.codemcp`. The default branch is independent of the discontinued, unrelated `legacy` product. **Never create a `-legacy` tag or change `legacy` when releasing this extension.**

## Version and tag policy

| Release concept | Example |
| --- | --- |
| Git tag and GitHub Release | `v1.0.0` |
| Extension/Rust/TypeScript version | `1.0.0` |
| Extension ID | `mewisme.codemcp` |
| Workflow file | `.github/workflows/release.yml` |

The tag is the version with a `v` prefix. Tags ending in `-legacy` belong to the discontinued product. A public pre-release is a different concept; no automatic prerelease mode is configured.

## Workflow

`.github/workflows/release.yml` handles both marketplaces and GitHub Releases. It runs **only** on a pushed `vX.Y.Z` tag. It rejects a tag if its commit is not reachable from the default branch, if project versions disagree, if the release notes are still marked unreleased, or if the exact commit has no successful `ci` push run (or a nearest green ancestor differing only in paths that `ci` ignores: `CHANGELOG.md`, community files, `.github` issue templates and `CODEOWNERS`). Existing release blockers must be signed off by the owner; passing CI alone does not waive them.

The workflow builds and smoke-tests the `win32-x64`, `linux-x64` and `linux-arm64` packages in separate OS runners (lint, typecheck and the test suites are not repeated: preflight requires them green in `ci` at the tagged commit; the macOS tests in `ci-macos` are not required), aggregates the artifacts, reruns VSIX and release-set verification, then generates `SHA256SUMS.txt`, `SBOM.cdx.json`, `release-manifest.json` and `RELEASE_NOTES.md`. A protected `marketplace-production` GitHub Environment gates publication. The environment MUST have a reviewer and an explicit environment variable `CODEMCP_RELEASE_ENABLED=true`; otherwise publication aborts.

Two jobs, `publish-microsoft` and `publish-open-vsx`, upload the SAME verified VSIX files, one job per registry; each needs the approval of the environment. If both succeed, the GitHub Release contains those three VSIX files, checksums, SBOM and release manifest. If either marketplace fails, the workflow fails and does NOT publish a successful GitHub Release. Because publication spans independent registries, partial success is possible; [run the failed job again](#failure-recovery).

`darwin-arm64` and `darwin-x64` follow, each on its own: `package-darwin-*` builds and smoke-tests it when a macOS runner is free, then `publish-darwin-*` (after the GitHub Release exists, with its own approval of the environment) publishes it to both registries and adds it to the release, writing `SHA256SUMS.txt`, `SBOM.cdx.json` and `release-manifest.json` again. A macOS job that GitHub gave no runner is run again with **Re-run failed jobs**.

## Publishing: both stores use OIDC

The Microsoft publisher `mewisme` has a **Trusted Publishing** policy for repository `mewisme/codemcp`, workflow `release.yml`, environment `marketplace-production`. The GitHub environment `marketplace-production` has required reviewers, deploys only `v*.*.*` tags and holds the variable `CODEMCP_RELEASE_ENABLED=true`.

Under Open VSX **Settings > Trusted Publishers**, register the `mewisme/codemcp` repository, workflow `release.yml` and GitHub Environment `marketplace-production`. This must match the workflow identity; the verified namespace must own the extension. For a private repository, Open VSX may require a temporary registration code in `OVSX_REGISTRATION_CODE` on the first trusted exchange; follow the registry's registration instructions. Never retain permanent tokens.

The workflow then uses:
- Microsoft: `pnpm exec vsce publish --oidc --packagePath <prebuilt VSIX>` (once per target).
- Open VSX: `ovsx publish <prebuilt VSIX> --trusted-publishing` (once per target).

OIDC in the GitHub Action job requires `permissions: id-token: write`. Both publisher policies must list **the exact file `release.yml`** and **the exact Environment `marketplace-production`**. The action authenticates automatically; do not manually create or paste an OIDC token.

For a new version, synchronize the package versions first, add `extensions/codemcp/releases/<version>.json` (the What's New notes in English and Vietnamese, plus any actions; import it in `src/releases.ts`), review and finalize its changelog entry, push the commit and verify CI, then tag:

```powershell
pnpm versions:set 1.0.0
pnpm versions:check
git tag -a v1.0.0 -m "Release v1.0.0"
git push origin v1.0.0
```

The `versions:set` command modifies files; commit those changes and obtain a green CI run before creating the tag. The commands above are examples, not an instruction to publish immediately.

The release preflight looks for a successful `ci` push run of the tagged commit. A run that only went green after a rerun of cancelled or failed jobs can be missing from that list for a while (macOS runner capacity causes such cancellations); if the preflight reports files changed since an older green commit, wait until the run is listed or push a new commit and use its first-attempt run. The preflight fails before anything is uploaded, so the tag may then be recreated as described below.

## Failure recovery

- Never delete or move a tag once ANY registry or the GitHub Release has the version. Only when the run failed before the first upload and both registries and the Releases page are verified empty for that version may the tag be recreated on a fixed commit.
- Never rerun publication by moving a tag that already published. Do not republish different VSIX bytes under the same version.
- If one registry failed, or stopped between two targets, use **Re-run failed jobs** on the same workflow run (within 60 days, while its `release-bundle` artifact exists). The job of the registry that succeeded is not run again. The failed one downloads what its registry already has, compares the SHA-256 with `SHA256SUMS.txt`, and uploads only the targets that are missing. The GitHub Release follows when both registries are complete.
- The job stops without uploading when a registry has other bytes under this version, or gives no clear answer. For other bytes, publish a new patch version.
- A registry may still be checking a file it accepted. It then looks missing, and the upload fails because the version exists. Wait until the registry shows the version and run the failed job again.
- To see what a registry lacks, without credentials and without publishing: put the `SHA256SUMS.txt` of the release in a directory and run `node scripts/published-vsix.mjs microsoft <directory>` or `node scripts/published-vsix.mjs open-vsx <directory>`.
- `--skip-duplicate` is not used: skipping an existing version without checking its bytes could conceal a mismatch.
- If a release needs correction, publish a new patch version with a new tag.

## Local checks (no publication)

```powershell
pnpm install --frozen-lockfile
pnpm versions:check
pnpm build
pnpm package
pnpm verify:vsix
node scripts/verify-release-set.mjs dist-vsix win32-x64
```

`verify-release-set` without targets requires the VSIX files of all five targets. The Windows-only invocation above is for local validation, not a publish approval. Linux and macOS tests run in GitHub CI only; do not rely on local WSL.

`release.yml` is tag-triggered only. Dry validation is through local commands and the existing branch CI.

## References

- Microsoft Trusted Publishing: https://code.visualstudio.com/api/working-with-extensions/publishing-extension
- Publisher management: https://marketplace.visualstudio.com/manage
- Open VSX account and publishing: https://open-vsx.org and https://github.com/eclipse-openvsx/openvsx/blob/main/cli/README.md
- GitHub Environment protection: https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments
