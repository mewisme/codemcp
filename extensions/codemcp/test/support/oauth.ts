// Gateway payloads for the OAuth tests (test doubles: shapes of the `oauth.*` and `ui.oauth.consent` contract).
export const STATUS = {
  enabled: true, state: "ready", issuer: "https://mcp.example.com", mcpUrl: "https://mcp.example.com/mcp", publicHost: "mcp.example.com", localOriginUrl: "http://127.0.0.1:8790",
  port: 8790, devLoopback: false, scopesOffered: ["read", "write"], pendingConsents: 0, grants: { active: 1, total: 2 }, issuerChanged: false,
};
export const CONSENT = {
  consentId: "consent-1234", decisionToken: "DECISION_TOKEN_must_never_be_shown", code: "K7PQ-2MXB", requestOrigin: "https://acme.example", startedAtUnixMs: 1_000_000, client: { display: "Acme Assistant", id: "https://acme.example/client.json", identity: "cimd", host: "acme.example" },
  redirectUri: "https://acme.example/callback", redirectHost: "acme.example", redirectLoopback: false, scopesRequested: ["read", "write", "control"], scopesAllowed: ["read", "write", "control"],
  resource: "https://mcp.example.com/mcp", issuer: "https://mcp.example.com", workspaceIdentity: "ws1:abc", generation: 3, expiresAtUnixMs: 2_000_000,
};
export const GRANT = { id: "g-1", clientId: "https://acme.example/client.json", clientDisplay: "Acme", identity: "cimd", scopes: ["read"], createdMs: 1, lastUsedMs: null, expiresMs: 99, status: "active", workspace: { identity: "w1", generation: 1 } };
