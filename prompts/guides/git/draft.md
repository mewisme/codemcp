---
title: Commit drafts and change provenance
summary: How git_draft classes uncommitted hunks as own, other, review or unattributed from changes_list evidence, and when a draft goes stale
tools:
  - git_draft
  - changes_list
  - git_commit_plan
  - git_hunks
guides:
  - git/selective-commit
---
# Commit drafts and change provenance

A draft answers "which of the uncommitted changes did I make through CodeMCP?" so that a commit contains only your own work. It never stages or commits anything.

## Where provenance comes from

The workspace host records every edit applied through CodeMCP's editor adapter (`edit_file`, `edit_lines`, `edit_apply`, `write_file`, rename, delete). It reads the text before, applies the edit, reads the result back from the editor and keeps, per file, a salted digest of each line plus the author of the line. The author is the authenticated caller of the tool call (plus the managed-agent attempt when one is attested); a value in tool arguments is never an author.

- `changes_list` shows your own records: id, operation, tool, files with before/after revisions, added/removed line counts, unsaved state and evidence. Filter with `id`, `operationId`, `path`, `root`, `limit`. Evidence is `verified` (applied and read back, text matched the intent) or `observed` (not confirmed or partly applied; no line is credited).
- No source text is kept. Everything lives in memory of the current workspace activation: a window reload, workspace change or deactivation drops it, and earlier edits then show as unattributed.
- Commands, tests and processes are recorded as observations that claim no file. Edits by the user in the editor, by `run_command`, by formatters (also format on save after your own edit) or by other callers are not yours.
- Limits: 500 records, 300 files, 20000 lines per file, 400000 lines in total; files over 1 MiB, binary files and credential files are not tracked line by line.

Provenance means "these lines were verifiably written by this caller in this activation". It does not mean the change is correct, reviewed, tested or wanted, and `unattributed` does not mean wrong: it only means no record exists.

## Classes

Each hunk of the diff against HEAD (and each untracked file, taken whole) gets one class for the requesting caller:

- `own`: every added line is a verified edit of exactly this caller (and attempt), and no neighbouring deletion was made by someone else.
- `other`: written for another caller. Can never be selected.
- `review`: mixed authors, some lines without a known author, another attempt of the same caller, or a foreign deletion next to it. Needs a human decision.
- `unattributed`: no line has a known author (user or command edits, earlier session), or the hunk only removes lines.

A file's class is the common class of its hunks, or `review` when they differ. Hunks carry `reason` when blocked or unclear.

## Preselection and blocked files

Only `own` hunks are preselected, and only in files that are saved in the editor, not staged by the user, not binary, and not credential/build-output/local-state files. Deleted files, renames, copies and mode-only changes are blocked, as are hunks that only remove lines (a deletion carries no recorded author). Untracked files are taken whole and cannot be split.

## Actions of `git_draft`

- `create` (default): build a draft for `root`, optionally limited to `paths`. Fails with `Conflict` while a merge, rebase or cherry-pick is in progress. Returns `draftId`, files, hunks (id, header, added/removed counts, attribution, selected) and the expiry. At most 300 files are in a draft; `filesOmitted` counts the changed files left out: name `paths` to draft those.
- `show`: current state plus a stale reason when one applies.
- `select`: `include` replaces the preselection with exact files or hunk ids (`{path, hunks?}`); `exclude` removes entries from the result. Taking `review` or `unattributed` content requires `acceptUnverified: true`, which puts the responsibility on you and the person; `other` is refused whatever you set. A refusal lists items with codes `unknown-path`, `unknown-hunk`, `blocked`, `whole-file`, `foreign`, `unverified` and leaves the draft unchanged.
- `discard`: forget the draft.

## Staleness

A draft lives 15 minutes, belongs to one caller, attempt and activation (at most 10 exist), and is re-checked every time it is shown, selected or planned. It is refused when HEAD, the branch or the index changed, when a merge/rebase started, when any file of the draft that is not blocked differs from when it was made, or when a selected file has unsaved editor changes ("save it and make a new draft"). Make a new draft; a stale one is never re-baselined.

## Next step

`git_commit_plan` with `draftId` and a Conventional Commit `message` (optionally `evidence` run ids) validates the selection and returns a plan; `git_commit_apply` then commits it, subject to the permission mode. A draft grants no commit authority. See `codemcp://help/git/selective-commit`.

## Example

1. Edit files with `edit_file`; run tests with `test_run`.
2. `git_draft {}` -> draft `D` with two own hunks and one unattributed hunk (the user's manual edit).
3. Show the person the three hunks. Keep the default selection unless they say the unattributed hunk belongs in the commit; then `git_draft {action: "select", draftId: D, include: [...], acceptUnverified: true}`.
4. `git_commit_plan {draftId: D, message: "fix(parser): reject empty input"}`.
