#!/usr/bin/env bash
# Fast local quality checks (subset of CI). Prefer: make check
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"

# Callers must grant an isolated configuration root (for example a
# CodeMCP-managed temporary directory); never fall back to the default root.
if [[ -z "${CM_CONFIG_DIR:-}" || ! -d "${CM_CONFIG_DIR}" ]]; then
  echo "error: set CM_CONFIG_DIR to an existing isolated directory before running checks" >&2
  exit 2
fi

echo "==> gofmt"
test -z "$(gofmt -l . | tee /dev/stderr)"

echo "==> go vet"
go vet ./...

echo "==> staticcheck"
# v0.8.2 decodes the export-data format emitted by Go 1.27.2+.
# Keep an incompatible globally installed binary untouched.
staticcheck_cmd="$(command -v staticcheck || true)"
if [[ -z "$staticcheck_cmd" ]] || [[ "$("$staticcheck_cmd" -version 2>/dev/null)" != "staticcheck 2026.2.2 (0.8.2)" ]]; then
  staticcheck_bin_dir="$(mktemp -d)"
  trap 'rm -rf "${staticcheck_bin_dir}"' EXIT
  GOBIN="$staticcheck_bin_dir" go install honnef.co/go/tools/cmd/staticcheck@v0.8.2
  staticcheck_cmd="$staticcheck_bin_dir/staticcheck"
fi
"$staticcheck_cmd" ./...

echo "==> go mod tidy -diff"
go mod tidy -diff

echo "==> go test (short packages smoke)"
go test ./internal/outboundpolicy/ ./internal/approval/ ./internal/config/ ./internal/secretstore/ -count=1

echo "==> Desktop parity strict activation"
go run ./cmd/desktopcoverage -check -require-active

echo "==> developer Go toolchain launch contract"
node --test scripts/dev/toolchain-contract.test.mjs

echo "==> shellcheck install.sh"
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck install.sh scripts/installer/test-unix.sh scripts/release/verify-windows-setup-payload.sh
else
  echo "skip: shellcheck not installed"
fi

echo "==> frontend lint/typecheck (if pnpm available)"
if command -v pnpm >/dev/null 2>&1 && [[ -d desktop/node_modules ]]; then
  pnpm --dir desktop lint
  pnpm --dir desktop typecheck
else
  echo "skip: pnpm or desktop/node_modules missing"
fi

echo "OK: local checks passed"
