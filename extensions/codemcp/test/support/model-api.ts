// Gateway payloads for the model endpoint tests (test doubles: the shapes of `model.endpoint.*`).
export const HEALTHY = { label: "main", maxConcurrent: 4, hasKey: true, health: { state: "healthy", inFlight: 1 } };
export const COOLING = { label: "spare", maxConcurrent: 2, hasKey: true, health: { state: "cooling", until: 10_120_000, inFlight: 0 } };
export const NOKEY = { label: "later", maxConcurrent: 2, hasKey: false, health: { state: "healthy", inFlight: 0 } };
export const MODEL = { id: "gpt-x", source: "discovered", contextWindow: 200_000, maxOutput: 8000, capabilities: { tools: true, images: true } };
export const MANUAL = { id: "local-7b", source: "manual", capabilities: { tools: false } };
export const ENDPOINT = { id: "openai", label: "OpenAI", family: "openai-chat", baseUrl: "https://api.example.com/v1", headers: [{ name: "X-Org", hasSecret: true }], accounts: [HEALTHY, COOLING], models: [MODEL, MANUAL], storedModels: [{ id: "local-7b", capabilities: { tools: false } }], timeoutMs: 120_000 };
export const ENDPOINTS = {
  endpoints: [ENDPOINT],
  policy: { workloads: { light: [], coding: [{ endpoint: "openai", model: "gpt-x", effort: "high" }, { endpoint: "openai", model: "local-7b" }], reasoning: [], multimodal: [] }, defaultEffort: "medium" },
  fault: null,
};
export const NO_ENDPOINTS = { endpoints: [], policy: { workloads: { light: [], coding: [], reasoning: [], multimodal: [] } }, fault: null };
