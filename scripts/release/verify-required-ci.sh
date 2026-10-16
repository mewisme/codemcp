#!/usr/bin/env bash
set -euo pipefail

# A release tag must not reuse a PR check, an older successful rerun, or a
# successful run for another SHA. Only the newest exact main-push CI run is
# authoritative; a newer pending/failed/cancelled run fails closed.
sha=${1:-}
if [[ ! "$sha" =~ ^[0-9a-fA-F]{40}$ ]]; then
  echo "::error::Expected a 40-character commit SHA for CI verification." >&2
  exit 1
fi
if [[ -z "${GITHUB_REPOSITORY:-}" ]]; then
  echo "::error::GITHUB_REPOSITORY is required to select the release CI run." >&2
  exit 1
fi

runs=$(gh run list \
  --repo "$GITHUB_REPOSITORY" \
  --workflow ci.yml \
  --commit "$sha" \
  --event push \
  --branch main \
  --limit 100 \
  --json databaseId,headSha,headBranch,event,status,conclusion,createdAt)

selected=$(jq -er --arg sha "$sha" '
  [ .[] | select(
    (.headSha | ascii_downcase) == ($sha | ascii_downcase) and
    .headBranch == "main" and .event == "push"
  ) ]
  | sort_by(.createdAt, .databaseId)
  | last
  | select(. != null and .status == "completed" and .conclusion == "success")
  | .databaseId
' <<< "$runs") || {
  echo "::error::The newest exact main-push CI run for $sha is missing, incomplete, or unsuccessful." >&2
  exit 1
}

echo "Verified successful main-push CI run $selected for $sha."
