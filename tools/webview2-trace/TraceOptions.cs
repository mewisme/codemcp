namespace CodeMcp.WebView2Trace;

internal sealed record TraceOptions(
    string Url,
    string Profile,
    string Output,
    string? Commands,
    string? Script,
    bool AllowInput,
    bool AllowScript,
    bool AllowCdp,
    bool Network,
    bool Console,
    int SampleMilliseconds,
    bool ExitAfterScript,
    bool AllowSubmit = false,
    string? RuntimeConfig = null,
    string? WslDistro = null)
{
    public static TraceOptions Parse(string[] args)
    {
        var options = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var flags = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var booleanFlags = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "--allow-input", "--allow-script", "--allow-cdp", "--allow-submit", "--network", "--console", "--exit-after-script"
        };
        for (var i = 0; i < args.Length; i++)
        {
            if (booleanFlags.Contains(args[i]))
            {
                if (!flags.Add(args[i])) throw new ArgumentException($"Duplicate option: {args[i]}");
                continue;
            }
            if (!args[i].StartsWith("--", StringComparison.Ordinal) || i + 1 >= args.Length ||
                args[i + 1].StartsWith("--", StringComparison.Ordinal))
                throw new ArgumentException($"Expected --option value, got: {args[i]}");
            if (!new[] { "--url", "--profile", "--output", "--commands", "--script", "--sample-ms", "--runtime-config", "--wsl-distro" }.Contains(args[i]))
                throw new ArgumentException($"Unknown option: {args[i]}");
            if (!options.TryAdd(args[i], args[++i])) throw new ArgumentException($"Duplicate option: {args[i - 1]}");
        }

        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var basePath = Path.Combine(local, "CodeMCP", "WebView2Trace");
        var output = Path.GetFullPath(options.GetValueOrDefault("--output") ?? Path.Combine(basePath, "traces", $"{DateTime.UtcNow:yyyyMMdd-HHmmss}-{Environment.ProcessId}"));
        var profile = Path.GetFullPath(options.GetValueOrDefault("--profile") ?? Path.Combine(basePath, "profiles", "isolated"));
        if (output.Equals(profile, StringComparison.OrdinalIgnoreCase) || output.StartsWith(profile + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("Trace output must not be inside the WebView2 profile");
        var url = options.GetValueOrDefault("--url") ?? "about:blank";
        if (!IsNavigable(url)) throw new ArgumentException("Initial URL must use https, http, or about:blank");
        var sample = 0;
        if (options.TryGetValue("--sample-ms", out var rawSample) && (!int.TryParse(rawSample, out sample) || sample is < 250 or > 60_000))
            throw new ArgumentException("--sample-ms must be 250..60000");
        if (flags.Contains("--exit-after-script") && !options.ContainsKey("--script"))
            throw new ArgumentException("--exit-after-script requires --script");

        return new TraceOptions(url, profile, output,
            PathOption("--commands"), PathOption("--script"),
            flags.Contains("--allow-input"), flags.Contains("--allow-script"), flags.Contains("--allow-cdp"),
            flags.Contains("--network"), flags.Contains("--console"), sample, flags.Contains("--exit-after-script"),
            flags.Contains("--allow-submit"), PathOption("--runtime-config"), options.GetValueOrDefault("--wsl-distro"));

        string? PathOption(string name) => options.TryGetValue(name, out var value) ? Path.GetFullPath(value) : null;
    }

    public static bool IsNavigable(string url) =>
        url == "about:blank" ||
        Uri.TryCreate(url, UriKind.Absolute, out var parsed) && (parsed.Scheme == "https" || parsed.Scheme == "http");

    public static string SafeUrl(string url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var parsed)) return "[invalid-url]";
        if (parsed.Scheme == "about") return "about:blank";
        return $"{parsed.Scheme}://{parsed.Authority}{parsed.AbsolutePath}";
    }
}
