using System.Text;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using System.Windows.Forms;

namespace CodeMcp.WebView2Trace;

internal sealed partial class TraceWindow : Form
{
    private readonly TraceOptions options;
    private readonly TraceLog log;
    private readonly WebView2 browser = new() { Dock = DockStyle.Fill };
    private readonly Label status = new() { AutoSize = true, Text = "Starting WebView2..." };
    private readonly TextBox input = new() { Width = 650, Text = "{\"action\":\"snapshot\"}" };
    private readonly System.Windows.Forms.Timer pump = new() { Interval = 200 };
    private readonly Queue<(TraceCommand Command, bool Script)> pending = new();
    private long commandOffset;
    private string incompleteLine = "";
    private bool ready;
    private bool busy;
    private int scriptRemaining;
    private DateTime nextSample;

    public TraceWindow(TraceOptions options)
    {
        this.options = options;
        log = new TraceLog(options.Output);
        Text = "CodeMCP WebView2 Trace";
        Width = 1380;
        Height = 920;

        var toolbar = new FlowLayoutPanel { Dock = DockStyle.Top, Height = 50, WrapContents = false, AutoScroll = true };
        var run = new Button { Text = "Run command", AutoSize = true };
        var snapshot = new Button { Text = "DOM snapshot", AutoSize = true };
        var devtools = new Button { Text = "DevTools", AutoSize = true };
        run.Click += (_, _) => Enqueue(input.Text);
        snapshot.Click += (_, _) => Enqueue("{\"action\":\"snapshot\"}");
        devtools.Click += (_, _) => { if (ready) browser.CoreWebView2.OpenDevToolsWindow(); };
        toolbar.Controls.AddRange([run, snapshot, devtools, input, status]);
        Controls.Add(browser);
        Controls.Add(toolbar);
        Shown += async (_, _) => await StartAsync();
        pump.Tick += async (_, _) => await TickAsync();
        FormClosed += (_, _) => { pump.Stop(); pump.Dispose(); log.Dispose(); };
    }

    private async Task StartAsync()
    {
        try
        {
            Directory.CreateDirectory(options.Profile);
            log.Write("start", new
            {
                profileMode = options.Profile.Contains(Path.Combine("WebView2Trace", "profiles"), StringComparison.OrdinalIgnoreCase) ? "isolated" : "explicit",
                initialUrl = TraceOptions.SafeUrl(options.Url),
                options.AllowInput, options.AllowScript, options.AllowCdp, options.Network, options.Console,
                options.SampleMilliseconds
            });

            if (options.Commands is { } commands)
            {
                Directory.CreateDirectory(Path.GetDirectoryName(commands)!);
                using var file = new FileStream(commands, FileMode.OpenOrCreate, FileAccess.Read, FileShare.ReadWrite);
                commandOffset = file.Length;
            }

            var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: options.Profile);
            await browser.EnsureCoreWebView2Async(environment);
            browser.CoreWebView2.Settings.AreDevToolsEnabled = true;
            browser.CoreWebView2.NavigationStarting += (_, e) => log.Write("navigation-start", new { url = TraceOptions.SafeUrl(e.Uri) });
            browser.CoreWebView2.NavigationCompleted += (_, e) =>
                log.Write("navigation-end", new { success = e.IsSuccess, error = e.WebErrorStatus.ToString(), url = TraceOptions.SafeUrl(browser.Source?.ToString() ?? "") });
            browser.CoreWebView2.ProcessFailed += (_, e) => log.Write("process-failed", new { kind = e.ProcessFailedKind.ToString() });
            await ConfigureEventsAsync();
            await NavigateAsync(options.Url);
            ready = true;

            if (options.Script is { } script)
            {
                foreach (var line in File.ReadLines(script))
                {
                    if (string.IsNullOrWhiteSpace(line)) continue;
                    if (Enqueue(line, true)) scriptRemaining++;
                }
            }
            nextSample = DateTime.UtcNow.AddMilliseconds(options.SampleMilliseconds);
            status.Text = "Ready — append JSONL commands or use Run command";
            pump.Start();
        }
        catch (Exception ex)
        {
            log.Write("startup-error", new { type = ex.GetType().Name, ex.Message });
            status.Text = "Failed to start. Prefer agent_webview_trace on the active Desktop; close Desktop before using its profile here.";
        }
    }

    private async Task ConfigureEventsAsync()
    {
        if (options.Console)
        {
            await browser.CoreWebView2.CallDevToolsProtocolMethodAsync("Runtime.enable", "{}");
            browser.CoreWebView2.GetDevToolsProtocolEventReceiver("Runtime.consoleAPICalled")
                .DevToolsProtocolEventReceived += (_, e) => OnDevToolsEvent("console", e.ParameterObjectAsJson);
            browser.CoreWebView2.GetDevToolsProtocolEventReceiver("Runtime.exceptionThrown")
                .DevToolsProtocolEventReceived += (_, e) => OnDevToolsEvent("exception", e.ParameterObjectAsJson);
        }
        if (options.Network)
        {
            await browser.CoreWebView2.CallDevToolsProtocolMethodAsync("Network.enable", "{}");
            browser.CoreWebView2.GetDevToolsProtocolEventReceiver("Network.requestWillBeSent")
                .DevToolsProtocolEventReceived += (_, e) => OnDevToolsEvent("network-request", e.ParameterObjectAsJson);
            browser.CoreWebView2.GetDevToolsProtocolEventReceiver("Network.responseReceived")
                .DevToolsProtocolEventReceived += (_, e) => OnDevToolsEvent("network-response", e.ParameterObjectAsJson);
        }
    }

    private void OnDevToolsEvent(string category, string payload)
    {
        try
        {
            using var json = JsonDocument.Parse(payload);
            var root = json.RootElement;
            if (category == "console")
            {
                var type = root.TryGetProperty("type", out var kind) ? kind.GetString() : "unknown";
                var args = root.TryGetProperty("args", out var values) && values.ValueKind == JsonValueKind.Array
                    ? values.EnumerateArray().Take(4).Select(value =>
                        value.TryGetProperty("value", out var v) ? v.ToString()[..Math.Min(200, v.ToString().Length)] : "[object]").ToArray()
                    : [];
                log.Write(category, new { type, args });
            }
            else if (category == "exception")
            {
                var details = root.TryGetProperty("exceptionDetails", out var value) ? value : default;
                log.Write(category, new { text = details.ValueKind == JsonValueKind.Object && details.TryGetProperty("text", out var message) ? message.ToString()[..Math.Min(300, message.ToString().Length)] : "unknown" });
            }
            else
            {
                var item = category == "network-request" ? root.GetProperty("request") : root.GetProperty("response");
                var url = item.TryGetProperty("url", out var urlValue) ? TraceOptions.SafeUrl(urlValue.GetString() ?? "") : "[unknown]";
                var method = item.TryGetProperty("method", out var verb) ? verb.GetString() : null;
                var statusCode = item.TryGetProperty("status", out var status) && status.TryGetInt32(out var code) ? code : (int?)null;
                log.Write(category, new { url, method, statusCode });
            }
        }
        catch (Exception ex) { log.Write("event-parse-error", new { category, ex.Message }); }
    }

    private async Task TickAsync()
    {
        if (!ready || busy) return;
        busy = true;
        try
        {
            ReadCommandFile();
            if (pending.Count > 0)
            {
                var (command, script) = pending.Dequeue();
                await ExecuteAsync(command);
                if (script && scriptRemaining > 0) scriptRemaining--;
                if (options.ExitAfterScript && options.Script is not null && scriptRemaining == 0 && pending.Count == 0)
                    BeginInvoke(Close);
            }
            else if (options.SampleMilliseconds > 0 && DateTime.UtcNow >= nextSample)
            {
                nextSample = DateTime.UtcNow.AddMilliseconds(options.SampleMilliseconds);
                await ExecuteAsync(TraceCommand.Parse("{\"action\":\"snapshot\",\"id\":\"sample\"}"));
            }
            else if (options.ExitAfterScript && options.Script is not null && scriptRemaining == 0)
                BeginInvoke(Close);
        }
        catch (Exception ex) { log.Write("pump-error", new { ex.Message }); }
        finally { busy = false; }
    }

    private bool Enqueue(string line, bool script = false)
    {
        try
        {
            if (line.Length > 250_000 || pending.Count >= 1000) throw new ArgumentException("Command size or queue limit exceeded");
            var command = TraceCommand.Parse(line);
            pending.Enqueue((command, script));
            log.Write("command-queued", new { command.Action }, command.Id);
            return true;
        }
        catch (Exception ex) { log.Write("command-invalid", new { ex.Message }); status.Text = ex.Message; return false; }
    }

    private void ReadCommandFile()
    {
        if (options.Commands is not { } path || !File.Exists(path)) return;
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
        if (stream.Length < commandOffset) { commandOffset = 0; incompleteLine = ""; }
        if (stream.Length == commandOffset) return;
        stream.Position = commandOffset;
        var length = (int)Math.Min(stream.Length - commandOffset, 256_000);
        var data = new byte[length];
        var count = stream.Read(data, 0, data.Length);
        commandOffset += count;
        var lines = (incompleteLine + Encoding.UTF8.GetString(data, 0, count)).Split('\n');
        incompleteLine = lines[^1];
        if (incompleteLine.Length > 250_000) { incompleteLine = ""; log.Write("command-invalid", new { reason = "incomplete line too long" }); }
        foreach (var line in lines[..^1]) if (!string.IsNullOrWhiteSpace(line)) Enqueue(line.TrimEnd('\r'));
    }

    private async Task<JsonElement> EvaluateAsync(string expression)
    {
        var response = await browser.CoreWebView2.ExecuteScriptAsync(expression);
        using var json = JsonDocument.Parse(response);
        return json.RootElement.Clone();
    }

    private async Task NavigateAsync(string url)
    {
        if (!TraceOptions.IsNavigable(url)) throw new ArgumentException("Navigation supports only http(s) and about:blank");
        var completed = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        void OnCompleted(object? _, CoreWebView2NavigationCompletedEventArgs args) => completed.TrySetResult(args.IsSuccess);
        browser.CoreWebView2.NavigationCompleted += OnCompleted;
        try
        {
            browser.CoreWebView2.Navigate(url);
            var success = await completed.Task.WaitAsync(TimeSpan.FromSeconds(45));
            if (!success) throw new InvalidOperationException("Navigation did not succeed");
        }
        finally { browser.CoreWebView2.NavigationCompleted -= OnCompleted; }
    }

    private async Task ExecuteAsync(TraceCommand command)
    {
        try
        {
            var result = await DispatchAsync(command);
            log.Write("command-result", new { command.Action, result }, command.Id);
            status.Text = $"Completed {command.Action} ({command.Id})";
        }
        catch (Exception ex)
        {
            log.Write("command-error", new { command.Action, type = ex.GetType().Name, ex.Message }, command.Id);
            status.Text = $"Failed {command.Action}: {ex.Message}";
        }
    }

    private async Task<object?> DispatchAsync(TraceCommand command)
    {
        switch (command.Action.ToLowerInvariant())
        {
            case "snapshot":
                if (command.Bool("html")) Require(options.AllowScript, "--allow-script");
                return await EvaluateAsync(DomScripts.Snapshot(command.Optional("selector") ??
                    "button,[role=menu],[role=dialog],[role=menuitem],[role=menuitemradio],[role=slider],[contenteditable]",
                    command.Int("limit", 40, 1, 200), command.Bool("html") && options.AllowScript));
            case "evaluate":
                Require(options.AllowScript, "--allow-script");
                return await EvaluateAsync(command.Required("expression"));
            case "focus":
                Require(options.AllowInput, "--allow-input");
                return await EvaluateAsync(DomScripts.Focus(command.Required("selector")));
            case "click":
                Require(options.AllowInput, "--allow-input");
                return await ClickAsync(command.Required("selector"));
            case "key":
                Require(options.AllowInput, "--allow-input");
                await SendKeyAsync(command.Required("key"));
                return new { pressed = command.Required("key") };
            case "text":
                Require(options.AllowInput, "--allow-input");
                await browser.CoreWebView2.CallDevToolsProtocolMethodAsync("Input.insertText",
                    JsonSerializer.Serialize(new { text = command.Required("text") }));
                return new { inserted = true };
            case "cdp":
                Require(options.AllowCdp, "--allow-cdp");
                var method = command.Required("method");
                if (method.Length > 120) throw new ArgumentException("CDP method name too long");
                return JsonDocument.Parse(await browser.CoreWebView2.CallDevToolsProtocolMethodAsync(method, command.Json("params"))).RootElement.Clone();
            case "navigate":
                var url = command.Required("url");
                await NavigateAsync(url);
                return new { url = TraceOptions.SafeUrl(url) };
            case "reload":
                browser.CoreWebView2.Reload();
                return new { reloading = true };
            case "wait":
                await Task.Delay(command.Int("ms", 250, 0, 10000));
                return new { waited = true };
            case "wait-for":
                return await WaitForAsync(command.Required("selector"), command.Int("timeoutMs", 5000, 100, 30000));
            case "screenshot":
                return await ScreenshotAsync(command.Id);
            case "trace-effort":
                Require(options.AllowInput, "--allow-input");
                return await TraceEffortAsync(command);
            case "trace-connector-prompt":
                Require(options.AllowInput, "--allow-input");
                Require(options.AllowSubmit, "--allow-submit");
                return await TraceConnectorPromptAsync(command);
            case "trace-turn":
                Require(options.AllowInput, "--allow-input");
                Require(options.AllowSubmit, "--allow-submit");
                await TraceEffortAsync(command);
                return await TraceConnectorPromptAsync(command);
            case "devtools":
                browser.CoreWebView2.OpenDevToolsWindow();
                return new { opened = true };
            case "close":
                BeginInvoke(Close);
                return new { closing = true };
            default:
                throw new ArgumentException($"Unknown action: {command.Action}");
        }
    }

    private static void Require(bool allowed, string flag)
    {
        if (!allowed) throw new InvalidOperationException($"Command requires explicit {flag}");
    }

    private async Task<object> ClickAsync(string selector)
    {
        var point = await EvaluateAsync(DomScripts.Point(selector));
        if (!point.GetProperty("ok").GetBoolean()) return point;
        var x = (int)Math.Round(point.GetProperty("x").GetDouble());
        var y = (int)Math.Round(point.GetProperty("y").GetDouble());
        foreach (var type in new[] { "mousePressed", "mouseReleased" })
        {
            await browser.CoreWebView2.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent",
                JsonSerializer.Serialize(new { type, x, y, button = "left", clickCount = 1 }));
        }
        return new { clicked = true, x, y };
    }

    private async Task SendKeyAsync(string key)
    {
        var code = key switch
        {
            "ArrowLeft" => 37,
            "ArrowUp" => 38,
            "ArrowRight" => 39,
            "ArrowDown" => 40,
            "Enter" => 13,
            "Escape" => 27,
            "Tab" => 9,
            "Backspace" => 8,
            "Space" => 32,
            _ => throw new ArgumentException("Unsupported key; use text for printable characters")
        };
        foreach (var type in new[] { "rawKeyDown", "keyUp" })
            await browser.CoreWebView2.CallDevToolsProtocolMethodAsync("Input.dispatchKeyEvent",
                JsonSerializer.Serialize(new { type, key = key == "Space" ? " " : key, code = key == "Space" ? "Space" : key,
                    windowsVirtualKeyCode = code, nativeVirtualKeyCode = code }));
    }

    private async Task<object> WaitForAsync(string selector, int timeout)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeout);
        while (DateTime.UtcNow < deadline)
        {
            var point = await EvaluateAsync(DomScripts.Point(selector));
            if (point.GetProperty("ok").GetBoolean()) return new { found = true };
            await Task.Delay(120);
        }
        throw new TimeoutException("Element not uniquely visible before timeout");
    }

    private async Task<object> ScreenshotAsync(string id)
    {
        var encoded = await browser.CoreWebView2.CallDevToolsProtocolMethodAsync("Page.captureScreenshot",
            "{\"format\":\"png\",\"captureBeyondViewport\":false}");
        using var response = JsonDocument.Parse(encoded);
        var image = Convert.FromBase64String(response.RootElement.GetProperty("data").GetString()!);
        if (image.Length > 25_000_000) throw new InvalidOperationException("Screenshot exceeds 25 MB");
        var directory = Path.Combine(options.Output, "screenshots");
        Directory.CreateDirectory(directory);
        var name = $"{DateTime.UtcNow:HHmmssfff}-{Guid.NewGuid():N}.png";
        await File.WriteAllBytesAsync(Path.Combine(directory, name), image);
        return new { file = $"screenshots/{name}", bytes = image.Length, commandId = id };
    }
}
