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
CM_BROKER_TEST_STATIC=1 "$binary" -test.run='^(TestRootlessStaticBinaryContract|TestRootlessSubordinateRangeValidation|TestRootlessKernelPreflightClassification|TestRootlessKernelEvidenceMarkerValidation|TestRootlessNamespaceMappingGate|TestRootlessSupplementaryGroupGate)$' -test.timeout=30s -test.v

if [[ -e "$config/n.sock" || -L "$config/n.sock" ]]; then
  printf '%s\n' 'SOURCE_NOT_VERIFIED: unprovisioned broker test socket path already exists' >&2
  exit 1
fi
for iteration in 1 2; do
  if output="$(go run ./cmd/credentialbroker --status --socket "$config/n.sock" --broker-uid "$(( $(id -u) + 1 ))" --controller-uid "$(id -u)" --socket-gid "$(( $(id -g) + 1 ))" 2>&1)"; then
    printf '%s\n' "FAIL_CLOSED: unprovisioned broker status probe $iteration unexpectedly succeeded" >&2
    exit 1
  fi
  if [[ "$output" != *'credential broker: independent broker and controller identities required'* || "$output" == *READY* ]]; then
    printf '%s\n' "FAIL_CLOSED: unprovisioned broker status probe $iteration lacked a specific rejection: $output" >&2
    exit 1
  fi
done
printf '%s\n' 'SOURCE_VERIFIED; STATIC_TEST_BINARY_VERIFIED; UNPROVISIONED_BROKER_STATUS_PROBES=2_DENIED; ROOTLESS_KERNEL_NOT_VERIFIED'
if [[ "$mode" == "source" ]]; then
  exit 0
fi

unset _CM_BROKER_ROOTLESS_ENTRY CM_BROKER_ROOTLESS_E2E CM_BROKER_CROSS_UID_TEST
if [[ "$mode" == "manual" ]]; then
  export CM_BROKER_ROOTLESS_MANUAL=1
  if [[ "$(id -u)" != 0 || "$(id -g)" != 0 ]]; then
    printf '%s\n' 'ROOTLESS_E2E NOT_VERIFIED: manual requires an already provisioned rootless user/mount/PID namespace with namespace-local UID/GID 0, not host root.' >&2
    printf '%s\n' 'Provision UID and GID maps for namespace IDs 0..4 to five distinct nonzero outside IDs, clear supplementary groups and permit a private procfs mount. No host configuration is changed by this script.' >&2
    exit 1
  fi
else
  unset CM_BROKER_ROOTLESS_MANUAL
  if [[ "$(id -u)" == 0 || "$(id -g)" == 0 ]]; then
    printf '%s\n' 'ROOTLESS_E2E NOT_VERIFIED: acceptance requires an unprivileged caller; use manual within a preprovisioned rootless namespace.' >&2
    exit 1
  fi
  missing=()
  for helper in unshare newuidmap newgidmap; do
    if ! command -v "$helper" >/dev/null 2>&1; then
      missing+=("$helper")
    fi
  done
  if (( ${#missing[@]} )); then
    printf 'ROOTLESS_E2E NOT_VERIFIED: missing required rootless helpers: %s\n' "${missing[*]}" >&2
    printf '%s\n' 'Operator prerequisite: install util-linux (unshare) and uidmap/shadow-utils (newuidmap/newgidmap), verify /etc/subuid and /etc/subgid each allocate at least four distinct non-root subordinate IDs, then rerun acceptance.' >&2
    printf '%s\n' 'Alternative: run manual inside an operator-preprovisioned rootless namespace mapping UID/GID 0..4 to five distinct nonzero outside IDs. A single effective UID 0 mapping is insufficient.' >&2
    exit 1
  fi
fi

if output="$(CM_BROKER_ROOTLESS_REQUIRED=1 "$binary" -test.run='^TestRootlessMultiUIDAcceptance$' -test.timeout=120s -test.v 2>&1)"; then
  printf '%s\n' "$output"
else
  printf '%s\n' "$output" >&2
  printf '%s\n' 'ROOTLESS_E2E NOT_VERIFIED: real host-kernel multi-UID acceptance failed' >&2
  exit 1
fi
for proof in \
  '--- PASS: TestRootlessMultiUIDAcceptance' \
  'ROOTLESS_E2E namespace gate=verified' \
  'ROOTLESS_E2E vault_key_nonce_worker_operator_dac=VERIFIED endpoint_peer_auth=VERIFIED broker_restarts=2 readiness_fail_closed=VERIFIED' \
  'ROOTLESS_E2E scoped_broker_restart=1 persisted_nonce_replay=DENIED fresh_signed_scope=ALLOWED' \
  'ROOTLESS_E2E scoped_broker_restart=2 persisted_nonce_replay=DENIED fresh_signed_scope=ALLOWED' \
  'ROOTLESS_E2E native_broker authorized_status=NOT_READY signed_scope=DENIED credential_export=DENIED worker_UID=3=DENIED' \
  'ROOTLESS_E2E forged_broker_UID=1 valid_socket_metadata=YES READY_status=DENIED'; do
  if [[ "$output" != *"$proof"* ]]; then
    printf 'ROOTLESS_E2E NOT_VERIFIED: missing required kernel proof: %s\n' "$proof" >&2
    exit 1
  fi
done
printf '%s\n' 'ROOTLESS_KERNEL_MULTI_UID_DAC_IPC_VERIFIED; PRODUCTION_BROKER_READY_NOT_VERIFIED'
