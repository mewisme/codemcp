# Releasing

A release candidate is built and verified locally or in CI. **Nothing here publishes, signs, tags or uploads.** Publishing
needs the owner's explicit approval and marketplace credentials that this repository does not contain.

## Build a candidate

```sh
pnpm install --frozen-lockfile
pnpm run versions:check
pnpm run build           # release Rust (source/cargo/home paths remapped) + bundles
pnpm run package         # for this platform; run on each target OS (or in CI)
pnpm run verify:vsix     # fails on developer paths, credentials, private references, bad manifests
pnpm run release:manifest# SHA256SUMS.txt, SBOM.cdx.json (Rust crates in the shipped binaries), release-manifest.json
pnpm run audit           # pnpm audit --prod + cargo deny check
pnpm --filter codemcp-integration-tests run smoke   # clean install of the VSIX in real VS Code, no Rust toolchain on PATH
```

`release-manifest.json` records the commit, whether the worktree was dirty, the artifacts with SHA-256, and
`"publishedTo": []`, `"signed": false`. Linux packages are built on Linux (for example in WSL or CI): the native module and
gateway are platform binaries.

## Compatibility between components

The extension, the protocol package, the gateway and the native module share one version and protocol revision. On a
mismatch the UI reports `incompatible` (UI and Diagnostics show it) and the gateway rejects the connection; nothing runs
across versions.

## Publishing (manual, not done)

1. Obtain explicit approval and credentials: a Visual Studio Marketplace publisher token for `mewisme` (`vsce`) and an Open
   VSX token (`ovsx`). Neither is stored here.
2. Sign if you have a signing key (`vsce package --sign-key`/`vsce publish` options); the candidates are unsigned.
3. Verify the checksums of the files you publish against `SHA256SUMS.txt` and re-run `verify:vsix` on exactly those files.
4. Publish each platform package (`vsce publish --packagePath <file>`; `ovsx publish <file> -p <token>`).
   5. Tag and release on the `vscode` branch only; never touch `main`, its tags or the Go release workflows.

## Install a candidate by hand

`code --install-extension codemcp-<version>-<platform>.vsix` (for a remote host the editor installs it on the remote; give it the
VSIX for the remote platform). Reload the window.

If you installed the earlier two-extension development builds, uninstall `mewisme.codemcp-ui` and `mewisme.codemcp-workspace`
yourself (Extensions view → Uninstall, locally and on each remote host). Nothing removes them for you and nothing deletes their
private storage.
