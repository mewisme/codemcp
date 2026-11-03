using System.Diagnostics;
using System.Text.Json;

namespace CodeMcp.WebView2Trace;

internal static class RuntimeConnectorConfig
{
    public static async Task<string> ResolveAsync(TraceOptions options)
    {
        var raw = options.RuntimeConfig is { } file
            ? await File.ReadAllTextAsync(file)
            : await ReadFromWslAsync(options.WslDistro);
        return ParseName(raw);
    }

    public static string ParseName(string json)
    {
        using var document = JsonDocument.Parse(json);
        var root = document.RootElement;
        if (!root.TryGetProperty("integrations", out var integrations) ||
            !integrations.TryGetProperty("chatgpt_web", out var chatgpt) ||
            !chatgpt.TryGetProperty("connector_name", out var name))
            throw new InvalidOperationException("integrations.chatgpt_web.connector_name is missing from runtime config");
        var value = name.ValueKind switch
        {
            JsonValueKind.Array when name.GetArrayLength() > 0 && name[0].ValueKind == JsonValueKind.String => name[0].GetString() ?? "",
            JsonValueKind.String => name.GetString() ?? "",
            _ => ""
        };
        if (value.Length is < 1 or > 128 || value != value.Trim() || value.Any(char.IsControl))
            throw new InvalidOperationException("Runtime connector name is empty or invalid");
        return value;
    }

    private static async Task<string> ReadFromWslAsync(string? distro)
    {
        const string source = "import json,os,pathlib; p=pathlib.Path(os.environ.get('CM_CONFIG_DIR') or (pathlib.Path.home()/'.cm'))/'config.json'; cfg=json.loads(p.read_text()); print(json.dumps({'integrations':{'chatgpt_web':{'connector_name':cfg['integrations']['chatgpt_web']['connector_name']}}}))";
        var start = new ProcessStartInfo("wsl.exe")
        {
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true
        };
        if (!string.IsNullOrWhiteSpace(distro))
        {
            start.ArgumentList.Add("--distribution");
            start.ArgumentList.Add(distro);
        }
        start.ArgumentList.Add("--exec");
        start.ArgumentList.Add("python3");
        start.ArgumentList.Add("-c");
        start.ArgumentList.Add(source);
        using var process = Process.Start(start) ?? throw new InvalidOperationException("Cannot start WSL runtime config reader");
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(12));
        try
        {
            var read = process.StandardOutput.ReadToEndAsync(timeout.Token);
            var drain = process.StandardError.ReadToEndAsync(timeout.Token);
            await process.WaitForExitAsync(timeout.Token);
            var output = await read;
            _ = await drain;
            if (process.ExitCode != 0 || output.Length is < 2 or > 4096)
                throw new InvalidOperationException("Unable to read connector name from WSL runtime config; use --runtime-config");
            return output;
        }
        catch (OperationCanceledException)
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
            throw new TimeoutException("WSL runtime connector config lookup timed out");
        }
    }
}
