using System.Text.Json;

namespace CodeMcp.WebView2Trace;

internal sealed record TraceCommand(string Id, string Action, JsonElement Parameters)
{
    public static TraceCommand Parse(string raw)
    {
        using var doc = JsonDocument.Parse(raw);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object) throw new ArgumentException("Command must be a JSON object");
        var action = ReadRequired(root, "action");
        var id = root.TryGetProperty("id", out var idValue) && idValue.ValueKind == JsonValueKind.String
            ? idValue.GetString()! : Guid.NewGuid().ToString("N")[..12];
        if (id.Length is < 1 or > 128 || action.Length is < 1 or > 50) throw new ArgumentException("Command id/action length invalid");
        return new TraceCommand(id, action, root.Clone());
    }

    private static string ReadRequired(JsonElement root, string name) =>
        root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String &&
        !string.IsNullOrWhiteSpace(value.GetString()) ? value.GetString()! : throw new ArgumentException($"Missing {name}");

    public string Required(string name) => ReadRequired(Parameters, name);

    public string? Optional(string name) => Parameters.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String
        ? value.GetString() : null;

    public int Int(string name, int fallback, int minimum, int maximum)
    {
        if (!Parameters.TryGetProperty(name, out var value)) return fallback;
        if (!value.TryGetInt32(out var number) || number < minimum || number > maximum)
            throw new ArgumentException($"{name} must be {minimum}..{maximum}");
        return number;
    }

    public bool Bool(string name) => Parameters.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.True;

    public string Json(string name, string fallback = "{}") => Parameters.TryGetProperty(name, out var value)
        ? value.GetRawText() : fallback;
}

internal sealed class TraceLog : IDisposable
{
    private readonly StreamWriter writer;
    private readonly object gate = new();

    public TraceLog(string directory)
    {
        Directory.CreateDirectory(directory);
        writer = new StreamWriter(new FileStream(Path.Combine(directory, "events.jsonl"), FileMode.CreateNew,
            FileAccess.Write, FileShare.ReadWrite)) { AutoFlush = true };
    }

    public void Write(string type, object? data = null, string? id = null)
    {
        var item = JsonSerializer.Serialize(new { at = DateTimeOffset.UtcNow, type, id, data });
        lock (gate) writer.WriteLine(item.Length <= 250_000 ? item : JsonSerializer.Serialize(new { at = DateTimeOffset.UtcNow, type, id, truncated = true }));
    }

    public void Dispose()
    {
        lock (gate) writer.Dispose();
    }
}
