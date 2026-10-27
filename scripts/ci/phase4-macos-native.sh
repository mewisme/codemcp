#!/usr/bin/env bash
# Darwin-native unit tests only. A successful test run is not an installed
# root-owned launchd service, independent OS accounts, or kernel acceptance.
set -euo pipefail

if [[ $# -ne 1 || "$1" != "source" ]]; then
  printf '%s\n' 'usage: scripts/ci/phase4-macos-native.sh source' >&2
  exit 2
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  printf '%s\n' 'Native macOS test execution requires Darwin; Linux cross-compile is not acceptance' >&2
  exit 2
fi

repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
cd -- "$repo"
if [[ -z "${CM_CONFIG_DIR:-}" || ! -d "$CM_CONFIG_DIR" || ! -d "$repo/.cm/tmp" ]]; then
  printf '%s\n' 'Require existing isolated CM_CONFIG_DIR under project .cm/tmp' >&2
  exit 2
fi

config="$(cd -- "$CM_CONFIG_DIR" && pwd -P)"
temporary="$(cd -- "$repo/.cm/tmp" && pwd -P)"
case "$config" in
  "$temporary"/*) ;;
  *) printf '%s\n' 'CM_CONFIG_DIR must be an isolated project test directory' >&2; exit 2 ;;
esac

export CM_CONFIG_DIR="$config"
go test -race -count=1 ./internal/credentialbroker/darwinprovision ./internal/credentialbroker/macipc ./internal/credentialbroker/platform ./internal/credentialbroker/worker ./cmd/machelp/...
go vet ./internal/credentialbroker/darwinprovision ./internal/credentialbroker/macipc ./internal/credentialbroker/platform ./internal/credentialbroker/worker ./cmd/machelp/...
go build -o "$config/phase4-darwin-helper" ./cmd/machelp
go build -o "$config/phase4-darwin-controller" ./cmd/machelp/controller

printf '%s\n' 'DARWIN_NATIVE_UNIT_TESTS_PASSED; LIVE_LAUNCHD_OS_PRINCIPAL_BOUNDARY_NOT_VERIFIED; NATIVE_NOT_READY'
