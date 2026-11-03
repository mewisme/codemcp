namespace CodeMcp.WebView2Trace;

internal static class SelfTest
{
    public static int Run()
    {
        try
        {
            var options = TraceOptions.Parse(["--url", "https://example.com/?token=private", "--allow-input", "--sample-ms", "500"]);
            Check(options.AllowInput && !options.AllowCdp && !options.AllowScript);
            Check(!options.AllowSubmit);
            Check(options.SampleMilliseconds == 500);
            Check(TraceOptions.SafeUrl(options.Url) == "https://example.com/");
            Check(TraceOptions.IsNavigable("about:blank"));
            Check(!TraceOptions.IsNavigable("file:///etc/passwd"));
            Check(!TraceOptions.IsNavigable("javascript:alert(1)"));
            Check(TraceCommand.Parse("{\"id\":\"t1\",\"action\":\"snapshot\",\"selector\":\"button\"}").Optional("selector") == "button");
            Check(TraceCommand.Parse("{\"action\":\"wait\",\"ms\":150}").Int("ms", 0, 0, 10000) == 150);
            MustFail(() => TraceCommand.Parse("{\"id\":\"x\"}"));
            MustFail(() => TraceOptions.Parse(["--sample-ms", "10"]));
            MustFail(() => TraceOptions.Parse(["--url", "file:///C:/secrets.txt"]));
            MustFail(() => TraceOptions.Parse(["--exit-after-script"]));
            Check(DomScripts.Snapshot("[role=\"slider\"]", 3, true).Contains("aria-valuenow"));
            Check(DomScripts.Focus("[data-reasoning-slider=true]").Contains(".focus()"));
            Check(RuntimeConnectorConfig.ParseName("{\"integrations\":{\"chatgpt_web\":{\"connector_name\":\"Configured MCP\"}}}") == "Configured MCP");
            Check(RuntimeConnectorConfig.ParseName("{\"integrations\":{\"chatgpt_web\":{\"connector_name\":[\"Preferred\",\"Fallback\"]}}}") == "Preferred");
            MustFail(() => RuntimeConnectorConfig.ParseName("{\"integrations\":{\"chatgpt_web\":{}}}"));
            var submitOptions = TraceOptions.Parse(["--allow-input", "--allow-submit", "--wsl-distro", "Ubuntu-24.04"]);
            Check(submitOptions.AllowInput && submitOptions.AllowSubmit && submitOptions.WslDistro == "Ubuntu-24.04");
            var turn = TraceCommand.Parse("{\"action\":\"trace-turn\",\"level\":\"high\",\"prompt\":\"Temporary Chat test\"}");
            Check(turn.Action == "trace-turn" && turn.Optional("level") == "high" && turn.Optional("prompt") == "Temporary Chat test");
            Console.WriteLine("WebView2 Trace self-test: passed");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"WebView2 Trace self-test failed: {ex}");
            return 1;
        }
    }

    private static void Check(bool condition)
    {
        if (!condition) throw new InvalidOperationException("Unexpected test result");
    }

    private static void MustFail(Action action)
    {
        try { action(); }
        catch (ArgumentException) { return; }
        catch (InvalidOperationException) { return; }
        throw new InvalidOperationException("Expected a validation failure");
    }
}
