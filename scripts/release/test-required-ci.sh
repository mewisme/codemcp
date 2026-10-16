#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

cat > "$tmp/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" != run || "$2" != list ]]; then exit 1; fi
cat "$CI_RUNS_FIXTURE"
EOF
chmod +x "$tmp/gh"

export PATH="$tmp:$PATH" GITHUB_REPOSITORY='mewis/codemcp'
sha='0123456789abcdef0123456789abcdef01234567'

assert_gate() {
  local expected=$1
  if PATH="$PATH" CI_RUNS_FIXTURE="$tmp/runs.json" bash "$repo_root/scripts/release/verify-required-ci.sh" "$sha" > "$tmp/output" 2>&1; then
    if [[ "$expected" != pass ]]; then
      echo "Expected CI verification to fail for $expected" >&2
      exit 1
    fi
  elif [[ "$expected" == pass ]]; then
    echo "Expected CI verification to succeed; output:" >&2
    cat "$tmp/output" >&2
    exit 1
  fi
}

cat > "$tmp/runs.json" <<EOF
[{"databaseId":1,"headSha":"$sha","headBranch":"main","event":"push","status":"completed","conclusion":"success","createdAt":"2026-10-16T01:00:00Z"}]
EOF
assert_gate pass

cat > "$tmp/runs.json" <<EOF
[{"databaseId":1,"headSha":"$sha","headBranch":"main","event":"push","status":"completed","conclusion":"success","createdAt":"2026-10-16T01:00:00Z"},
 {"databaseId":2,"headSha":"$sha","headBranch":"main","event":"push","status":"completed","conclusion":"failure","createdAt":"2026-10-16T02:00:00Z"}]
EOF
assert_gate fail

cat > "$tmp/runs.json" <<EOF
[{"databaseId":1,"headSha":"$sha","headBranch":"main","event":"push","status":"completed","conclusion":"success","createdAt":"2026-10-16T01:00:00Z"},
 {"databaseId":2,"headSha":"$sha","headBranch":"main","event":"push","status":"in_progress","conclusion":null,"createdAt":"2026-10-16T02:00:00Z"}]
EOF
assert_gate fail

cat > "$tmp/runs.json" <<EOF
[{"databaseId":1,"headSha":"$sha","headBranch":"main","event":"pull_request","status":"completed","conclusion":"success","createdAt":"2026-10-16T01:00:00Z"}]
EOF
assert_gate fail

cat > "$tmp/runs.json" <<EOF
[{"databaseId":1,"headSha":"0000000000000000000000000000000000000000","headBranch":"main","event":"push","status":"completed","conclusion":"success","createdAt":"2026-10-16T01:00:00Z"}]
EOF
assert_gate fail

echo 'Exact CI run selection regression tests passed.'
