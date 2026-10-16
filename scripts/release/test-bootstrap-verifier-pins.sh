#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$root"

# SHA-256 pins must remain literal constants in the delivered bootstrap
# scripts. Resolving an expected hash dynamically from the target release
# would let a replaced verifier approve a replaced CodeMCP executable.
manifest=scripts/release/bootstrap-verifier.sha256
for platform in linux_amd64 linux_arm64 darwin_amd64 windows_amd64; do
  binary="codemcp_verify_${platform}"
  if [[ "$platform" == windows_amd64 ]]; then binary="$binary.exe"; fi
  expected=$(awk -v name="$binary" '$2 == name { print $1 }' "$manifest")
  if [[ ! "$expected" =~ ^[0-9a-f]{64}$ ]]; then
    echo "invalid or missing pinned SHA-256 for $binary" >&2
    exit 1
  fi
  if [[ "$platform" == windows_amd64 ]]; then
    grep -Fq "\$bootstrapSha256WindowsAmd64 = '$expected'" install.ps1 || {
      echo 'PowerShell bootstrap verifier hash drifted from the release pins' >&2
      exit 1
    }
  else
    os=${platform%%_*}
    arch=${platform##*_}
    constant="BOOTSTRAP_SHA256_${os^^}_${arch^^}"
    if ! grep -Fq "$constant='$expected'" install.sh ||
       ! grep -Fq "$os/$arch) verifier_sha256=\"\$$constant\"" install.sh; then
      echo "Unix bootstrap verifier hash drifted for $platform" >&2
      exit 1
    fi
  fi
done

grep -Fq 'verifierActual' install.ps1 || { echo 'PowerShell verifier SHA-256 gate missing' >&2; exit 1; }
grep -Fq 'verifier_actual' install.sh || { echo 'Unix verifier SHA-256 gate missing' >&2; exit 1; }
echo 'Bootstrap verifiers are pinned independently of the target release.'