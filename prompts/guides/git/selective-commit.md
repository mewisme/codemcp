---
title: Selective commits with plans
summary: The git_hunks, git_commit_plan and git_commit_apply flow, plan validation, expiry, alternate index, hooks and failure behaviour
tools:
  - git_hunks
  - git_status
  - git_diff
  - git_commit_plan
  - git_commit_apply
  - git_draft
guides:
  - git/draft
  - git/conflicts
---
# Selective commits with plans

CodeMCP commits in two steps. `git_commit_plan` validates and stages nothing. `git_commit_apply` creates the commits. Neither pushes, amends, resets, switches branches or retries.

## 1. Choose what to commit

- `git_hunks` lists changed files with hunk ids (stable under edits elsewhere; equal changes in one file are numbered, so read the ids again after a commit), untracked files (the first 500; `untrackedTotal` counts all), the paths the user already staged (`userStaged`), the snapshot (HEAD, branch, index digest, merge/rebase in progress), a `sensitive` flag per file, in `unsaved` the files whose editor text is not on disk and therefore not in the diff, and `selectable` (false for a file whose name the tools cannot take, for example a reserved device name; the person commits it). `against` can be `head` (default), `index` or `staged`.
- Or use `git_draft` to take only the changes you verifiably made (`codemcp://help/git/draft`).
- A file may be taken whole (`{path}`) or by hunk ids (`{path, hunks}`). Untracked and binary files can only be taken whole. Renames show as delete plus add; commit both paths together.

## 2. Plan

`git_commit_plan` takes `groups` (1-20 commits in order of definition, each with `message`, `files` up to 200, optional `dependsOn` as 1-based group positions and `evidence`) or `draftId` plus `message` (one commit; `groups` and `draftId` together are an error). Messages must be Conventional Commits: `type(scope): subject` with a type from feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert; lowercase scope; first line at most 100 characters and no trailing period; a blank line before the body. The type must fit the files (for example no `feat` or `fix` for documentation-only changes), a named scope or path must match the change, and wording that labels work by plan or progress (phase, milestone, roadmap, sprint, checkpoint, work in progress) or vague subjects are rejected.

The result is either `valid: true` with `planId`, `planDigest`, the apply `order` and expiry, or `valid: false` with `problems`, each with `group`, `code` and message. Codes include: `in-progress`, `detached-head`, `no-head`, `forbidden-path` (credential, build-output or local-state file; never committed), `unchanged`, `unsaved` (the editor holds text that is not on disk; save the file first), `prestaged` (the user staged that file; set `includeStaged` only if the person agrees), `prestaged-differs` (a hunk selection of a file whose staged version is neither the file as it is now nor what the plan commits, so it would undo part of the commit: take the whole file or have it unstaged), `hunks` (the hunks no longer add up to the file), `unknown-hunk`, `duplicate-hunk`, `duplicate-file`, `binary-hunks`, `new-file-hunks`, dependency-order codes, message codes (`header`, `type`, `scope`, `subject`, `body`, `type-mismatch`, `scope-mismatch`, `label`, `vague`) and `evidence*`. Fix and plan again.

`evidence` are your own `test_run` ids. They must be finished, passing runs bound to the exact working tree being committed (`evidence-running`, `evidence-failed`, `evidence-unbound`, `evidence-stale` otherwise). Evidence is recorded in the result; `independentlyTested` is always false because a run on the whole working tree does not prove each commit passes alone.

A plan expires after 15 minutes, at most 20 plans are kept per workspace, and a plan belongs to the caller and workspace activation that made it.

## 3. Show the person, then apply

Show the person the plan: each commit message, its files and hunks, any `includeStaged` or `acceptUnverified` decision. Call `git_commit_apply {planId, planDigest?, intent?}` only when the person asked to commit. It is a write tool, so it is subject to the current permission mode: approval may be requested, and Read Only refuses it. `idempotencyKey` makes a repeated call fail instead of running twice.

What apply does, for each group in plan order:

1. Re-checks that HEAD, branch and index digest equal the plan, no merge/rebase is in progress, HEAD is not detached, and every planned file still has exactly the approved content and no unsaved editor text (and, with evidence, that the working tree still matches the tested one). Otherwise it discards the plan and stops with `Conflict`: "plan again".
2. Builds the commit in an alternate index that starts at HEAD, stages exactly the content computed when the plan was made (a hunk goes to the line its diff names, never to similar text, and line endings are kept), and verifies that only those paths differ.
3. Runs `git commit` with the user's own hooks; `--no-verify` is never used.
4. Verifies that the new commit's parent and tree are exactly what was staged (a hook that rewrites files fails this check), then refreshes the user's index for the committed paths the user had not staged and for files taken whole with `includeStaged`.

The user's own staged changes never enter a commit and stay staged, except for files planned with `includeStaged`. The result lists commits (hash, group, paths, subject), `head`, `branch`, `userStagedPreserved`, `userIndexRefreshed` (with `userIndexNote` when it could not be refreshed) and what remains uncommitted. If a step fails, the error lists the commits that already exist; nothing is amended, reset or retried. That holds for a cancelled call too: a commit that was already created when a slow post-commit hook was stopped is in that list. Inspect with `git_log` and `git_status`. Nothing is ever pushed.

## Repository limits

`git_status`, `git_diff`, `git_hunks` and the other read tools refuse a repository that defines Git clean/smudge/process filter drivers (other than git-lfs), because Git would run those programs; inspect such a repository yourself. Experiments refuse it too. They run no other program the repository names either: changes inside a submodule are not looked at (only a moved submodule commit shows), signatures are not checked, and content a partial clone lacks is not fetched (the call fails; the person fetches it). A diff over 2 MB must be narrowed with `paths`.

When the workspace folder lies inside a larger repository, the tools show and commit only changes of that folder, with paths relative to it. Commit messages are still checked against the paths from the top of the repository.

`git_diff` and `git_show` leave out credential files, name them in `withheld`, and mask text that looks like a secret.

## Foreign and unattributed changes

If `git_hunks` shows hunks you did not write, do not include them silently: ask the person. A draft never selects another caller's hunks. Files the user staged are refused unless `includeStaged` is set.

## Conflicts and in-progress operations

Planning and applying refuse while a merge, rebase or cherry-pick is in progress (`in-progress`). Resolve conflicts first (`codemcp://help/git/conflicts`); finishing or aborting the operation is done by the person or with their own tools.

## Example

1. `git_hunks {}` -> file `src/a.ts` hunks `h1`, `h2`; `docs/a.md` whole.
2. `git_commit_plan {groups: [{message: "fix(a): handle empty list", files: [{path: "src/a.ts", hunks: ["h1"]}]}, {message: "docs(a): describe the empty case", files: [{path: "docs/a.md"}], dependsOn: [1]}]}`.
3. Show the plan; once the person agrees, `git_commit_apply {planId}`.
