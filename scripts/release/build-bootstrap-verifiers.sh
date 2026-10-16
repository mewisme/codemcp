#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$root"

output=${1:-.release-staging/bootstrap}
mkdir -p "$output"
output=$(cd "$output" && pwd)

# Freeze the Go toolchain and the source-visible build flags. The hashes are
# deliberately pinned in the bootstrap installers, not discovered via the
# network or the same release whose integrity we are trying to establish.
test "$(go env GOVERSION)" = go1.27.0 || {
  echo 'bootstrap verifier build requires exactly Go 1.27.0' >&2
  exit 1
}

for target in linux_amd64 linux_arm64 darwin_amd64 windows_amd64; do
  os=${target%%_*}
  arch=${target##*_}
  binary="codemcp_verify_${target}"
  if [[ "$os" == windows ]]; then binary="$binary.exe"; fi
  echo "Building pinned bootstrap verifier for $target"
  CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build \
    -buildvcs=false -trimpath -ldflags='-s -w -buildid=' \
    -o "$output/$binary" ./cmd/cm-verify
done

manifest=scripts/release/bootstrap-verifier.sha256
if [[ "${2:-}" == '--print-hashes' ]]; then
  (cd "$output" && sha256sum codemcp_verify_*)
  exit 0
fi

test -f "$manifest" || { echo "missing pinned bootstrap verifier hashes: $manifest" >&2; exit 1; }
(
  cd "$output"
  sha256sum --check "$root/$manifest"
)
echo 'All bootstrap verifier binaries match the committed SHA-256 pins.'