# Local Blocks helpers

`localblocks` is an optional, standalone, read-only Go package for later CodeMCP integration. It reads caller-supplied strings and bytes only. It does not execute commands, start processes, read files, contact a network, or change workspace state.

```go
suggestions := localblocks.Suggest("git status")
summary, err := localblocks.SummarizeTestOutput(output, 4096)
first, err := localblocks.FirstError(output, 1024)
```

- `Suggest(command)` returns at most one `Suggestion{Name, Reason, Equivalent}` for a recognized simple read-only shell command (`pwd`, `ls`, `cat`, `grep`, `rg`, `find`, `git status`, `git diff`, `git log`). It rejects shell operators, quoting, flags, unsupported commands, and commands over 4096 bytes. `Equivalent` is a descriptive CodeMCP tool signature, **not** an executable command or an assertion of exact shell semantics. Future callers must independently validate all arguments and permissions.
- `SummarizeTestOutput(raw, maxBytes)` returns the original output when it fits. Otherwise it selects original recognized diagnostics and adjacent indented details, or an original prefix if there are no recognized diagnostics. It appends `MissingContextMarker` whenever output is omitted; it never constructs a new failure message.
- `FirstError(raw, maxBytes)` returns the first recognized diagnostic, including immediately indented details for failure headers, in the original line-ending format. With no recognized diagnostic, it returns `"", nil` rather than inventing a failure. Long diagnostics receive the missing-context marker.

Both output helpers enforce `maxBytes` on the final string **including** the marker. Nonpositive budgets return `ErrInvalidBudget`; an omitted excerpt with a budget too small to fit the marker returns `ErrBudgetTooSmall`. Recognition is intentionally conservative and not a replacement for a test runner's structured results. No network access or external dependencies are required.