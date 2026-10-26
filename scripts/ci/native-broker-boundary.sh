#!/usr/bin/env bash
# Native broker source verification or strict host-kernel acceptance. Never installs
# principals, modifies service state or promotes a NOT_READY broker.
set -euo pipefail

mode="${1:-}"
if [[ $# -ne 1 || ( "$mode" != "source" && "$mode" != "acceptance" && "$mode" != "manual" ) ]]; then
  printf '%s\n' 'usage: scripts/ci/native-broker-boundary.sh source|acceptance|manual' >&2
  exit 2
fi

repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
cd -- "$repo"
if [[ -z "${CM_CONFIG_DIR:-}" || ! -d "$CM_CONFIG_DIR" ]]; then
  printf '%s\n' 'Native broker tests require an existing isolated CM_CONFIG_DIR' >&2
  exit 2
fi

config="$(cd -- "$CM_CONFIG_DIR" && pwd -P)"
temporary="$(cd -- "$repo/.cm/tmp" && pwd -P)"
case "$config" in
  "$temporary"/*) ;;
  *) printf '%s\n' 'CM_CONFIG_DIR must be a project-owned isolated directory under .cm/tmp' >&2; exit 2 ;;
esac

export CM_CONFIG_DIR="$config"

go test -count=1 ./internal/credentialbroker/... ./internal/runtime/shell ./cmd/credentialbroker ./cmd/workerhelper ./cmd/brokerprovision ./cmd/brokerplatform ./cmd/windowsbroker ./cmd/machelp/...
go vet ./internal/credentialbroker/... ./internal/runtime/shell ./cmd/credentialbroker ./cmd/workerhelper ./cmd/brokerprovision ./cmd/brokerplatform ./cmd/windowsbroker ./cmd/machelp/...
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go test -c -o "$config/native-broker-windowsipc.test.exe" ./internal/credentialbroker/windowsipc
GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go test -c -o "$config/native-broker-macipc.test" ./internal/credentialbroker/macipc
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go test -c -o "$config/native-broker-windows-principals.test.exe" ./internal/credentialbroker/platform
GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go test -c -o "$config/native-broker-mac-principals.test" ./internal/credentialbroker/platform
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -o "$config/native-broker-windowsbroker.exe" ./cmd/windowsbroker
GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go build -o "$config/native-broker-machelp" ./cmd/machelp
GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go build -o "$config/native-broker-machelp-controller" ./cmd/machelp/controller
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -o "$config/native-broker-brokerplatform-windows.exe" ./cmd/brokerplatform
GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go build -o "$config/native-broker-brokerplatform-mac" ./cmd/brokerplatform
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build ./internal/credentialbroker/winprovision
GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go build ./internal/credentialbroker/darwinprovision

if [[ "$(uname -s)" == "Linux" ]]; then
  bash scripts/ci/linux-rootless-acceptance.sh source
fi
if [[ "$mode" == "source" ]]; then
  printf '%s\n' 'SOURCE_VERIFIED; NATIVE_NOT_READY; HOST_KERNEL_ACCEPTANCE_NOT_RUN'
  exit 0
fi

if [[ "$(uname -s)" != "Linux" ]]; then
  printf '%s\n' 'Native broker multi-UID kernel acceptance requires Linux/WSL' >&2
  exit 1
fi

printf '%s\n' 'Native broker: REQUIRED isolated multi-UID kernel DAC and IPC acceptance'
bash scripts/ci/linux-rootless-acceptance.sh "$mode"
printf '%s\n' 'LINUX_ROOTLESS_KERNEL_ACCEPTANCE_PASSED; CROSS_PLATFORM_HOST_ACCEPTANCE_PENDING'
