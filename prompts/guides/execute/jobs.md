---
title: Execute background jobs
summary: Running long cells in the background with background and foregroundMs, reading them with execute_status and stopping them
tools:
  - execute
  - execute_status
  - execute_interrupt
guides:
  - execute/overview
  - execute/tools
---
# Execute background jobs

A cell that still runs 45 seconds after its call arrived is answered with `status: running` and a `callId`, and goes on: its `tool.*` calls keep working, `wait` (`action: call`) returns its output tail and then its result, `process_cancel` (`callId`) stops it. Do not repeat the call. Such a cell may run 10 minutes unless `timeoutMs` says otherwise. A cell started by another cell or a subagent, or by a client without `wait`, stays in its call (default 120000).

`background: true` is different: the call returns after `foregroundMs` with a job, and the cell LOSES the CodeMCP tools. Use it only for a cell that needs no tools and that you want to leave at once.

## Flow

1. `execute {language, code, background: true, foregroundMs: 5000}`. The call waits `foregroundMs` (0 to 30000, default 5000). If the cell finishes in that time you get the normal result and no job exists.
2. Otherwise the call returns `state: "background"` with a `jobId` (`evj-` plus 16 hex digits) and NO output. The cell keeps running in its kernel; nothing is reported finished while it runs.
3. `execute_status {jobId, waitMs}` returns the job: `queued` (behind another cell of the session), `running`, `stopping` (a stop was asked and the process tree is not yet confirmed gone), or how it ended: `completed`, `failed`, `cancelled`, `timedOut`, `died`, together with the complete result a foreground call would have returned. `waitMs` (0 to 30000, default 0) waits up to that long for it to finish; poll again if it is still running.
4. `execute_interrupt {jobId}` stops it like an interrupt stops a cell (3 second grace, then the process tree is killed, same `termination` outcome); a job still queued is dropped.

## Rules

- The original `timeoutMs` counts from the start of the cell and is not extended.
- Once the `execute` call has returned, the cell can no longer call CodeMCP tools: `ToolError` with code `UnsupportedCapability`. Calls in flight at that moment are cancelled. So a background cell cannot use `tool.*`, `read`, `write`, `sh`, or `subagent()`; do tool work in the foreground, or have the background cell only compute and write via its language's own APIs. Subagent runs the cell started end as `cancelled` when the `execute` call returns; start work that must outlive the call with `subagent_start` directly, not from a cell.
- The approval of a background cell says the code keeps running in the background. The cell is one `eval_cell` in the operations list and can be stopped there.
- A job belongs to the caller that started it; another caller sees its id as unknown.
- At most 4 jobs per caller and 8 in the editor run at once (`RateLimited` beyond that). A finished job's result stays readable for ten minutes (at most 40 finished jobs). Jobs and kernels end with the workspace activation: nothing survives a handoff.

## Example

```
execute {language: "py", code: "import time; time.sleep(60); 'done'", background: true, foregroundMs: 2000, timeoutMs: 300000}
-> {state: "background", jobId: "evj-0123456789abcdef"}
execute_status {jobId: "evj-0123456789abcdef", waitMs: 30000}
-> running ... or completed with the result
```
