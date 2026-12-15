---
title: Reviews
summary: Static-only reviews of a diff, optional chat-provider review through review_assist, SARIF import, statuses and findings
tools:
  - review_diff
  - review_commit
  - review_branch
  - review_assist
  - review_import
  - review_status
guides:
  - git/draft
---
# Reviews

A review is an immutable snapshot of a diff plus findings about its added lines.

## Start a review

- `review_diff`: uncommitted changes against HEAD (`against` may be `index` or `staged`; `paths` narrows).
- `review_commit`: one commit (`rev`, HEAD by default).
- `review_branch`: HEAD against the merge base of `base`.

Each returns a `reviewId` immediately with static-only findings. An empty diff or one larger than 2 MB is refused with `InvalidRequest`. Reviews belong to the caller and workspace activation that created them, last one hour, and at most 20 are kept.

Static checks run over added lines and the editor's diagnostics: unresolved conflict markers (P0), credential-like text (P0, masked in output), credential or local-state files in the change (P1), leftover `debugger` statements (P2), and diagnostics on added lines (error P1, warning P2, other P3). They are heuristics. "Clean" means only that these checks found nothing; no model has read the change.

## Findings

Each has severity P0 (must fix) to P3, confidence, path, line, title, evidence and `source` (`static`, `agent` or `imported`). Findings are checked against the files again every time; one whose line text no longer matches is `stale` and does not count toward the verdict. Duplicates at the same place and title merge, keeping the highest confidence.

## Model-assisted review

`review_assist {reviewId, provider, focus?}` (`chatgpt-web` or `claude-web`; the old id `claude-chat` is accepted as a deprecated alias of `claude-web` for one release) creates up to four browser chat tasks, splitting a large diff by file. The prompt is the secret-masked diff plus fixed instructions, with your `focus` text as the last paragraph. The person sends it in a private chat and hands the reply back; CodeMCP sends nothing itself and unattended use is blocked by provider terms. It needs user approval, can be started once per review (`Conflict` afterwards) and is not fabricated if no backend is available.

The reply must be JSON matching the findings schema. `review_status` collects finished tasks, drops findings that do not point at an added line of the snapshot, and turns a suggested fix into an edit proposal only when its `oldText` appears exactly once in the file (status text says "proposal created; apply with edit_apply" or why it is unverified). Provider replies are untrusted: treat findings and suggestions as claims to verify.

## Import

`review_import {reviewId, sarif}` adds results from a SARIF 2.1.0 document you already have (at most 1 MB, 20 runs, 500 results per run). Results need a workspace-relative path and a start line; others are counted in `droppedLocations`. Findings are `imported`, confidence 0.6, level error -> P1, warning -> P2, otherwise P3.

## Status and verdict

`review_status` returns the `verdict`: `pending` (reviewer tasks outstanding), `blocking` (a live P0 or P1), `incomplete` (a reviewer ended without a valid findings document), `attention` (a live P2) or `clean`. It also reports `mode` (`static-only` or `model-assisted`), reviewers and `problems` such as dropped findings.

## Example

1. `review_diff {}` -> `review-...`, verdict `blocking`: P0 credential-like text at `src/cfg.ts:12`.
2. Show the person; fix after they agree, then `review_diff {}` again for a fresh snapshot (an old review never updates its diff).
3. Optionally `review_assist` and later `review_status`.
