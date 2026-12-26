// A local OpenAI- and Anthropic-compatible provider for the dr3 pass: model lists only (no inference), fake keys, loopback.
//   OpenAI family:    <url>/openai/v1/models   (context_length, no effort levels: they are unknown)
//   Anthropic family: <url>/anthropic/v1/models (capabilities.effort: verified levels, none, or unstated)
// A key starting with "sk-fake-bad" answers 401, "sk-fake-down" answers 503; every other "sk-fake-" key works.
import { createServer } from "node:http";

export const KEYS = { good: "sk-fake-dr3-good", other: "sk-fake-dr3-other", bad: "sk-fake-bad-dr3", down: "sk-fake-down-dr3" };

const effort = (...levels) => ({ supported: levels.length > 0, ...Object.fromEntries(levels.map((l) => [l, { supported: true }])) });
const ANTHROPIC_MODELS = [
  { id: "fixture-model-a", display_name: "Fixture Model A", max_input_tokens: 200_000, max_tokens: 64_000, capabilities: { effort: effort("low", "medium", "high", "max"), thinking: { supported: true }, image_input: { supported: true } } },
  { id: "fixture-model-b", display_name: "Fixture Model B (reasoning, levels unpublished)", max_input_tokens: 200_000, max_tokens: 32_000, capabilities: { thinking: { supported: true } } },
  { id: "fixture-model-c", display_name: "Fixture Model C (no effort)", max_input_tokens: 128_000, max_tokens: 8_000, capabilities: { effort: effort() } },
  { id: "fixture-model-d", display_name: "Fixture Model D", max_input_tokens: 400_000, max_tokens: 64_000, capabilities: { effort: effort("low", "high") } },
];
const OPENAI_MODELS = Array.from({ length: 12 }, (_, i) => ({ id: `fixture-gpt-${String(i + 1).padStart(2, "0")}`, context_length: 128_000 + i * 1000 }));

/** Starts the server; `seen` records each request's path and whether it carried a key (never the key itself). */
export async function startProvider() {
  const seen = [];
  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    const family = path.startsWith("/anthropic/") ? "anthropic" : path.startsWith("/openai/") ? "openai" : undefined;
    const key = String(req.headers["x-api-key"] ?? String(req.headers.authorization ?? "").replace(/^Bearer /, ""));
    seen.push({ path, keyed: key.length > 0 });
    const answer = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (!family || !path.endsWith("/v1/models")) return answer(404, { error: { type: "not_found_error", message: "no such route" } });
    if (key.startsWith("sk-fake-down")) return answer(503, { error: { type: "overloaded_error", message: "the fixture is down" } });
    if (!key.startsWith("sk-fake-") || key.startsWith("sk-fake-bad")) return answer(401, { error: { type: "authentication_error", message: "invalid fixture key" } });
    if (family === "anthropic") return answer(200, { data: ANTHROPIC_MODELS, has_more: false, last_id: ANTHROPIC_MODELS.at(-1).id });
    return answer(200, { object: "list", data: OPENAI_MODELS });
  });
  await new Promise((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, anthropicBase: `${url}/anthropic/v1`, openaiBase: `${url}/openai/v1`, seen, close: () => new Promise((ok) => server.close(ok)) };
}
