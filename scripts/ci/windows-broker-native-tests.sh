#!/usr/bin/env bash
# Execute Windows Go unit-test binaries on the actual Windows kernel through
# WSL interop. This does not install services, accounts, keys or ACL policies.
set -euo pipefail

repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
cd -- "$repo"

if [[ "$(uname -s)" != "Linux" ]] || ! command -v powershell.exe >/dev/null 2>&1 ||
   ! command -v wslpath >/dev/null 2>&1 || [[ -z "${CM_CONFIG_DIR:-}" ]] ||
   [[ ! -d "$CM_CONFIG_DIR" ]]; then
  printf '%s\n' 'Windows native tests require WSL interop and an isolated CM_CONFIG_DIR' >&2
  exit 2
fi

dir="$(cd -- "$CM_CONFIG_DIR" && pwd -P)"
tmp="$(cd -- "$repo/.cm/tmp" && pwd -P)"
case "$dir" in
  "$tmp"/*) ;;
  *) printf '%s\n' 'Windows tests require CM_CONFIG_DIR under project .cm/tmp' >&2; exit 2 ;;
esac

export CM_CONFIG_DIR="$dir"
windows_dir="$(wslpath -w "$dir")"
for entry in \
  'platform:./internal/credentialbroker/platform' \
  'windowsipc:./internal/credentialbroker/windowsipc' \
  'winprovision:./internal/credentialbroker/winprovision' \
  'worker:./internal/credentialbroker/worker' \
  'workerhelper:./cmd/workerhelper' \
  'windowsbroker:./cmd/windowsbroker' \
  'brokerplatform:./cmd/brokerplatform'; do
  name="${entry%%:*}"
  package="${entry#*:}"
  exe="native-broker-${name}-windows.test.exe"
  GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go test -c -o "$dir/$exe" "$package"
  printf 'Windows native unit tests: %s\n' "$name"
  powershell.exe -NoProfile -NonInteractive -Command "& \"${windows_dir}\\${exe}\""
done

printf '%s\n' 'WINDOWS_NATIVE_UNIT_TESTS_PASSED; SCM_SERVICE_IDENTITY_AND_LIVE_BROKER_NOT_VERIFIED'
