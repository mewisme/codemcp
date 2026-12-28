// Gateway payloads for the model endpoint tests: the reply of `model.endpoint.list` recorded from the real gateway
// (model-endpoints.json, held to it by integration-tests/test/subagent-e2e.test.ts), with the values the tests need put into it.
import { readFileSync } from "node:fs";

type Facts = Record<string, unknown>;
interface Recorded {
  endpoints: (Facts & { family: string; accounts: (Facts & { label: string })[]; models: (Facts & { id: string; source: string })[] })[];
  policy: Facts;
}

export const RECORDED = JSON.parse(readFileSync(new URL("./model-endpoints.json", import.meta.url), "utf8")) as Recorded;
const endpoint = RECORDED.endpoints[0]!;
// Left out of the doubles below, for a test to add itself: when a list was fetched, and which version of which profile this is.
const account: Recorded["endpoints"][number]["accounts"][number] = { ...endpoint.accounts[0]! };
delete account["discovery"];
const found = endpoint.models.find((m) => m.source === "discovered")!;
const typed = endpoint.models.find((m) => m.source === "manual")!;

export const HEALTHY = { ...account, label: "main", maxConcurrent: 4, hasKey: true, health: { state: "healthy", inFlight: 1 } };
export const COOLING = { ...account, label: "spare", maxConcurrent: 2, hasKey: true, health: { state: "cooling", until: 10_120_000, inFlight: 0 } };
export const MODEL = { ...found, id: "gpt-x", contextWindow: 200_000, maxOutput: 8000, capabilities: { tools: true, images: true }, accounts: ["main", "spare"] };
export const MANUAL = { ...typed, id: "local-7b", contextWindow: null, capabilities: { tools: false }, accounts: ["main", "spare"] };
export const ENDPOINT = { ...endpoint, creationId: undefined, revision: undefined, id: "openai", label: "OpenAI", baseUrl: "https://api.example.com/v1", headers: [{ name: "X-Org", hasSecret: true }], accounts: [HEALTHY, COOLING], models: [MODEL, MANUAL], storedModels: [{ id: "local-7b", capabilities: { tools: false } }], timeoutMs: 120_000 };
export const ENDPOINTS = {
  ...RECORDED,
  templates: [],
  endpoints: [ENDPOINT],
  policy: { workloads: { light: [], coding: [{ endpoint: "openai", model: "gpt-x", effort: "high" }, { endpoint: "openai", model: "local-7b" }], reasoning: [], multimodal: [] }, defaultEffort: "medium" },
};
export const NO_ENDPOINTS = { ...RECORDED, endpoints: [], policy: { workloads: { light: [], coding: [], reasoning: [], multimodal: [] } } };
