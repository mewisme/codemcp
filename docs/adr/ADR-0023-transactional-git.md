# ADR-0023: Git commits use an alternate index and validated plans

Status: accepted

## Context
Git tools are read-only. Staging in the user's index would change user state.

## Decision
- Staging happens in a temporary index (`GIT_INDEX_FILE`); the user's index is untouched and compared by digest before and after.
- Plans are validated against the real diff: paths and hunks exist, groups are acyclic, no secret or build-output files, message is Conventional Commits and contains no progress-label wording.
- Applying needs explicit approval, re-checks HEAD and index digest, and never pushes, amends, rebases, resets or switches branches.
- Argv-only `git` invocation, no shell strings.

## Consequences
New tools in the workspace extension; hooks run as configured by the user.
