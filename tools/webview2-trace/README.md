# WebView2 Trace

Independent Windows WebView2 diagnostic harness for CodeMCP. Runs without Tauri or the Go runtime and can inspect or drive the page through WebView2/CDP. It is not restricted to ChatGPT or effort controls.

## Preferred: trace an existing managed agent

When CodeMCP Desktop is running, prefer the MCP `agent_webview_trace` tool, which evaluates inside the **existing leased managed-agent WebView2** using Desktop's shared userdata. It does not create a new window, contend for the WebView2 profile lock, or require copying a login. Obtain an `agent_id` from `agent_list` after starting a ChatGPT Web subagent:

```json
{"workspace_id":"ws_example","agent_id":"agent_0123456789abcdef","action":"inspect"}
```

For read-only validation, set `"action":"test"` with `"suite":"composer"`, `"effort"`, `"connector"`, or `"plus"`. These suites inspect the **current** DOM state, so a closed menu is reported as closed rather than opened automatically. They do not click buttons, type, navigate, or send prompts. Use the MCP `screenshot` tool with `target=webview`, `agent_id`, and local approval for visual evidence. Both tools reject expired or foreign agent leases. Only numeric and boolean structure diagnostics are returned from `agent_webview_trace`.

The standalone C# window below is a **fallback** when Desktop cannot host an active agent surface or when interactive CDP-level investigation is explicitly needed. It must not open Desktop's occupied userdata concurrently. Temporary Chat avoids ordinary conversation history, but does not make connector operations side-effect-free; the managed trace suites therefore never submit prompts or invoke tools.

## Requirements

- Windows with Microsoft Edge WebView2 Runtime.
- .NET SDK 9 to build (the published executable needs the matching .NET Windows Desktop runtime).

Build from PowerShell:

```powershell
dotnet build tools/webview2-trace/WebView2Trace.csproj -c Release
dotnet tools/webview2-trace/bin/Release/net9.0-windows/WebView2Trace.dll --self-test
```

## Start a trace

The default WebView2 profile is isolated under `%LOCALAPPDATA%\CodeMCP\WebView2Trace\profiles\isolated`. To use the **existing Desktop login**, close CodeMCP Desktop completely and explicitly pass its WebView2 user-data directory. WebView2 may reject simultaneous use of the same directory (`0x8007139F`). Do not copy, delete, or overwrite the profile to work around that lock.

```powershell
dotnet run --project tools/webview2-trace/WebView2Trace.csproj -- `
  --url "https://chatgpt.com/?temporary-chat=true" `
  --profile "$env:LOCALAPPDATA\com.mewisme.codemcp.desktop\webviews\openai" `
  --output ".cm\tmp\audits\webview2-session" `
  --commands ".cm\tmp\audits\webview2-session\commands.jsonl" `
  --allow-input --allow-script --console --network
```

The harness has a native WebView2 window, a JSON command textbox, a DOM snapshot button, and an optional DevTools window. It follows the normal Windows WebView2 process lifecycle. Closing the harness releases its profile. The harness does **not** send prompts or interact with the page by default; actions must be entered manually or supplied through the command feed.

Use `--url about:blank` for a completely isolated smoke run. All output is local; the tool does not create a network-accessible debugging port.

## JSONL commands

Place one JSON object per line in the `--commands` file, appending after the harness starts. The file is tailed while the process is running; existing lines are ignored on startup. Alternatively, use `--script <file>` to run a prepared JSONL batch after the initial page navigation. `--exit-after-script` closes the harness when the batch finishes. Results are correlated by `id` (generated when omitted).

```jsonl
{"id":"page","action":"snapshot","selector":"button,[role=menuitem],[role=slider]","limit":50}
{"id":"wait","action":"wait-for","selector":"#prompt-textarea","timeoutMs":10000}
{"id":"open","action":"click","selector":"button[aria-haspopup=menu]"}
{"id":"focus","action":"focus","selector":"[data-reasoning-slider=true]"}
{"id":"right","action":"key","key":"ArrowRight"}
{"id":"verify","action":"snapshot","selector":"[role=slider],[data-reasoning-slider=true]"}
{"id":"image","action":"screenshot"}
```

`click` requires exactly one visible, unobstructed CSS selector match and sends native CDP mouse events. `focus` focuses a uniquely matched element. `key` sends native CDP keydown/keyup (arrows, Enter, Escape, Tab, Backspace, Space); `text` uses native `Input.insertText`. For printable characters, use `text` rather than `key`.

## ChatGPT Temporary Chat scenarios

The harness includes two reusable, verified scenarios. They operate only on `https://chatgpt.com/?temporary-chat=true` with an empty composer and no previous messages. When needed, the harness opens a fresh Temporary Chat automatically. These scenarios use built-in, narrowly scoped DOM scripts and **do not** require `--allow-script` or `--allow-cdp`.

Preset JSONL scripts are included in [`scenarios/`](scenarios/): `effort.jsonl`, `connector-prompt.jsonl`, and `turn.jsonl`. Start one with `--script tools/webview2-trace/scenarios/turn.jsonl --exit-after-script`, or append any of the actions below to the live `--commands` feed.

```jsonl
{"id":"effort","action":"trace-effort","level":"high"}
{"id":"connector-submit","action":"trace-connector-prompt","prompt":"This is a Temporary Chat connector trace. Please reply with a short confirmation."}
```

Use `{"action":"trace-turn","level":"high","prompt":"Temporary Chat connector smoke test."}` to run both scenarios in order, stopping before prompt entry if effort selection fails. For an effort-only diagnostic, send `trace-effort` by itself. The only supported levels are `medium` and `high`, both verified from the live slider's ARIA bounds; the first/Instant tick is never chosen.

The connector name is resolved **at execution time**, without a hardcoded default, from the first (highest-priority) item in `integrations.chatgpt_web.connector_name` in the WSL CodeMCP runtime's `~/.cm/config.json` (or its `CM_CONFIG_DIR/config.json`). To target a nondefault runtime or config root, pass `--wsl-distro NAME` or `--runtime-config PATH` pointing at that runtime's `config.json`. The legacy string representation is also accepted. Only the connector name is retrieved from WSL; the rest of the configuration is neither logged nor copied into the trace.

The connector scenario triggers `@` once, waits for the `plugins` section, matches the exact configured connector name, and requires a structured mention token to survive menu dismissal. It then appends the prompt through native CDP input, verifies its contents, clicks Send **once**, and waits for evidence that submission was accepted. It never falls back to an unverified plain `@name` text prefix or resends after an ambiguous submit. Both `--allow-input` and `--allow-submit` are required for connector submission; the effort-only scenario needs only `--allow-input`.

```powershell
dotnet run --project tools/webview2-trace/WebView2Trace.csproj -- `
  --url "https://chatgpt.com/?temporary-chat=true" `
  --profile "$env:LOCALAPPDATA\com.mewisme.codemcp.desktop\webviews\openai" `
  --output ".cm\tmp\audits\webview2-turn" `
  --commands ".cm\tmp\audits\webview2-turn\commands.jsonl" `
  --allow-input --allow-submit
```

The trace records stage-by-stage control evidence, slider ticks, connector-selection success, and send acceptance. It does not copy the test prompt into ordinary trace results. A raw screenshot, JavaScript evaluation, or enabled console capture may still include sensitive page contents.

| Action | Fields | Opt-in required |
| --- | --- | --- |
| `snapshot` | `selector?`, `limit?` (1–200), `html?` | `--allow-script` only for `html: true` |
| `evaluate` | `expression` (JavaScript) | `--allow-script` |
| `cdp` | `method`, `params?` (CDP JSON object) | `--allow-cdp` |
| `click`, `focus` | `selector` | `--allow-input` |
| `key` | `key` | `--allow-input` |
| `text` | `text` | `--allow-input` |
| `navigate` | `url` (`http(s)` or `about:blank`) | — |
| `reload`, `devtools`, `screenshot`, `close` | — | — |
| `wait` | `ms` (0–10000) | — |
| `wait-for` | `selector`, `timeoutMs?` (100–30000) | — |
| `trace-effort` | `level` (`medium` or `high`) | `--allow-input` |
| `trace-connector-prompt` | `prompt?` | `--allow-input`, `--allow-submit` |
| `trace-turn` | `level?`, `prompt?` | `--allow-input`, `--allow-submit` |

Pass `--sample-ms 1000` for periodic DOM snapshots (250–60000 ms); `--console` enables console/exception CDP events, and `--network` enables request/response metadata. Neither collects HTTP bodies, headers, cookies, or query strings. `--allow-cdp` grants unrestricted CDP access; use it only when you intend to inspect or change browser state.

## Output and safety

`--output` defaults to a unique timestamped folder under `%LOCALAPPDATA%\CodeMCP\WebView2Trace\traces`. It contains `events.jsonl` and optional `screenshots/*.png`. Command results, DOM text, screenshots, explicit `evaluate` expressions, and CDP responses **may contain sensitive page data**. Store project-local trace output under `.cm/tmp/audits/` (Git-ignored); never commit captured sessions, copied profiles, credentials, or screenshots.

When specifying `--output`, use a fresh folder for each run; an existing `events.jsonl` is never overwritten.

Input commands, JavaScript evaluation, and raw CDP calls are disabled unless explicitly enabled by flags. The caller controls the target website, commands, and lifecycle. For logged-in ChatGPT testing, use a Temporary Chat unless persistent conversation changes are intentional. A normal read-only probe needs no opt-in flags.
