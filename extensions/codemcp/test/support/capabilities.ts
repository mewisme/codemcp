// What the gateway answers to `capabilities.snapshot`, for the tests of the Capabilities page and commands.
export const DIGEST = `sha256:${"a".repeat(64)}`;

export const rawServer = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "docs", alias: "docs", scope: "project", state: "effective", trust: "trusted", health: "ready", transport: "streamableHttp", target: "https://mcp.example.com/mcp", digest: DIGEST,
  source: { scope: "project", root: 0, path: ".agents/mcp.json", pointer: "/servers/docs" }, shadowed: [], auth: { type: "bearer", credential: "missing" }, counts: { tools: 2, resources: 0, prompts: 0 },
  review: { url: "https://mcp.example.com/mcp", env: [], auth: { type: "bearer", credentialRef: "work" }, toolCategories: {}, cwd: null, runOn: "workspace", timeoutMs: null, tools: { include: [], exclude: [] } }, ...over,
});

export const rawDefinition = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: "tool", name: "greet", exposed: "custom__greet", scope: "project", state: "effective", digest: DIGEST,
  source: { scope: "project", root: 0, path: ".agents/tools/greet.json", pointer: "" }, shadowed: [], description: "Says hello", trust: "untrusted", ...over,
});

export const rawSnapshot = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ revision: "sha256:r1", protocol: "2026-07-28", servers: [rawServer()], definitions: [rawDefinition()], diagnostics: [], profile: { available: [] }, ...over });

/** `URL` as Node 18.15 has it, for `vi.stubGlobal`. */
export function withoutCanParse(): typeof URL {
  const Old = class extends URL {};
  Object.defineProperty(Old, "canParse", { value: undefined });
  return Old;
}
