#!/usr/bin/env bash
set -euo pipefail

mode="${1:-}"
if [[ $# -ne 1 || ( "$mode" != "source" && "$mode" != "acceptance" && "$mode" != "manual" ) ]]; then
  printf '%s\n' 'usage: scripts/ci/linux-rootless-acceptance.sh source|acceptance|manual' >&2
  exit 2
fi

repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
cd -- "$repo"
if [[ "$(uname -s)" != "Linux" ]]; then
  printf '%s\n' 'ROOTLESS_E2E NOT_VERIFIED: Linux is required' >&2
  exit 1
fi
if [[ -z "${CM_CONFIG_DIR:-}" || ! -d "$CM_CONFIG_DIR" || ! -d "$repo/.cm/tmp" ]]; then
  printf '%s\n' 'CM_CONFIG_DIR must be an existing project-owned isolated directory under .cm/tmp' >&2
  exit 2
fi
config="$(cd -- "$CM_CONFIG_DIR" && pwd -P)"
temporary="$(cd -- "$repo/.cm/tmp" && pwd -P)"
case "$config" in
  "$temporary"/*) ;;
  *) printf '%s\n' 'CM_CONFIG_DIR must be under the workspace .cm/tmp directory' >&2; exit 2 ;;
esac
export CM_CONFIG_DIR="$config"
binary="$config/credentialbroker-rootless.test"
CGO_ENABLED=0 go test -c -o "$binary" ./internal/credentialbroker
CM_BROKER_TEST_STATIC=1 "$binary" -test.run='^(TestRootlessStaticBinaryContract|TestRootlessSubordinateRangeValidation|TestRootlessKernelPreflightClassification|TestRootlessNamespaceMappingGate|TestRootlessSupplementaryGroupGate)$' -test.timeout=30s -test.v

for iteration in 1 2; do
  if output="$(go run ./cmd/credentialbroker --status --socket "$config/nonexistent-broker.sock" --broker-uid "$(( $(id -u) + 1 ))" --controller-uid "$(id -u)" --socket-gid "$(( $(id -g) + 1 ))" 2>&1)"; then
    printf '%s\n' "FAIL_CLOSED: go run restart $iteration unexpectedly accepted an absent broker" >&2
    exit 1
  fi
  if [[ "$output" != *'credential broker:'* || "$output" == *READY* ]]; then
    printf '%s\n' "FAIL_CLOSED: go run restart $iteration lacked a broker rejection: $output" >&2
    exit 1
  fi
done
printf '%s\n' 'SOURCE_VERIFIED; STATIC_TEST_BINARY_VERIFIED; GO_RUN_RESTARTS_FAIL_CLOSED; ROOTLESS_KERNEL_NOT_VERIFIED'
if [[ "$mode" == "source" ]]; then
  exit 0
fi

unset _CM_BROKER_ROOTLESS_ENTRY CM_BROKER_ROOTLESS_E2E CM_BROKER_CROSS_UID_TEST
if [[ "$mode" == "manual" ]]; then
  export CM_BROKER_ROOTLESS_MANUAL=1
else
  unset CM_BROKER_ROOTLESS_MANUAL
fi

CM_BROKER_ROOTLESS_REQUIRED=1 "$binary" -test.run='^TestRootlessMultiUIDAcceptance$' -test.timeout=120s -test.v
printf '%s\n' 'ROOTLESS_KERNEL_MULTI_UID_DAC_IPC_VERIFIED; PRODUCTION_BROKER_READY_NOT_VERIFIED'
