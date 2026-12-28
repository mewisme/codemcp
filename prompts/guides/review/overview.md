---
title: Reviews
summary: Static-only reviews of a diff, SARIF import, statuses and findings
tools:
  - review_diff
  - review_commit
  - review_branch
  - review_import
  - review_status
guides:
  - git/draft
---
# Reviews

A review is an immutable snapshot of a diff plus findings about its added lines.

## Start a review

- `review_diff`: uncommitted changes against HEAD (`against` may be `index` or `staged`; `paths` narrows). New files that Git does not track yet are reviewed too, except with `staged`.
- `review_commit`: one commit (`rev`, HEAD by default).
- `review_branch`: HEAD against the merge base of `base`.

Each returns a `reviewId` immediately with static-only findings. An empty diff or one larger than 2 MB is refused with `InvalidRequest`. New files that no longer fit in the 2 MB, or cannot be read, are named in `unreviewed`. Text that is not saved in the editor is not reviewed; those files are named in `unsaved`. Reviews belong to the caller and workspace activation that created them, last one hour, and at most 20 are kept.

Static checks run over added lines and the editor's diagnostics: unresolved conflict markers (P0), credential-like text (P0, masked in output), credential or local-state files in the change (P1), leftover `debugger` statements (P2), and diagnostics on added lines (error P1, warning P2, other P3). They are heuristics. "Clean" means only that these checks found nothing; no model has read the change.

## Findings

Each has severity P0 (must fix) to P3, confidence, path, line, title, evidence and `source` (`static` or `imported`). Findings on uncommitted changes are checked again every time, against the file on disk or, with `staged`, the index; one whose line text no longer matches is `stale` and is not counted. Findings of a commit or branch are never stale: what they describe does not change. Duplicates at the same place and title merge, keeping the highest confidence.

## Import

`review_import {reviewId, sarif}` adds results from a SARIF 2.1.0 document you already have (at most 1 MB, 20 runs, 500 results per run). Results need a path relative to the reviewed folder, or a file URI inside it, and a start line; others are counted in `droppedLocations`. Findings are `imported`, confidence 0.6, level error -> P1, warning -> P2, otherwise P3.

## Status and verdict

`review_status` returns the `verdict`, the first that applies: `blocking` (a live P0 or P1), `outdated` (a P0 or P1 is stale: its line changed or moved, which does not prove it was fixed; start a new review), `incomplete` (new files were not reviewed, or findings beyond 200 are not listed), `attention` (a live P2) or `clean`. `problems` says in words what was left out. `mode` is always `static-only`.

## Example

1. `review_diff {}` -> `review-...`, verdict `blocking`: P0 credential-like text at `src/cfg.ts:12`.
2. Show the person; fix after they agree, then `review_diff {}` again for a fresh snapshot (an old review never updates its diff).
3. For a reading by a model, start a read-only subagent (`codemcp://help/subagent/overview`) and check what it reports yourself.
