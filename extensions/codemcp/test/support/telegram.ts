// Gateway payloads for the Telegram tests (test doubles: shapes of the `telegram.*` contract in CONTRACT.md). Synthetic ids and
// tokens only; nothing here is a real account, bot or code.
export const BOT_TOKEN = "123456:TEST_fake_token_value";
export const CODE = "f4a2Bn_x-9QpTt8J6KsL2w";
export const QR_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29" shape-rendering="crispEdges"><rect width="29" height="29" fill="#ffffff"/><path d="M1 1h7v7h-7z" fill="#000000"/></svg>';
export const WINDOW = "win-1";

export const STATUS = {
  revision: 3, enabled: true, pairingAllowed: true, state: "connected", hasCredential: true, bot: { id: "9000001", username: "codemcp_test_bot", name: "CodeMCP Test" },
  polling: { lastSuccessAtMs: 9_999_000, retryAtMs: undefined }, counts: { accounts: 1, pending: 1 }, queue: { depth: 0, sent: 4, failed: 1, unknown: 0 }, storage: "ok", webhookActive: false, reviewWindow: WINDOW,
};
export const IDENTITY = { userId: "7000001", chatId: "7000001", username: "alice_t", firstName: "Alice", lastName: "Tester", languageCode: "en" };
export const REQUEST = { requestId: "req-1", sessionId: "sess-1", identity: IDENTITY, state: "pending", createdAtMs: 9_990_000, expiresAtMs: 10_290_000 };
export const PAIRING = { sessionId: "sess-1", code: CODE, link: `https://t.me/codemcp_test_bot?start=${CODE}`, qrSvg: QR_SVG, createdAtMs: 9_990_000, expiresAtMs: 10_290_000, pending: 1 };
export const ACCOUNT = {
  ...IDENTITY, userId: "7000002", chatId: "7000002", role: "viewer", status: "paired", pairedAtMs: 9_000_000, lastSeenAtMs: 9_900_000,
  capabilities: { "telegram.help": true, "monitoring.status": true, "tools.execute": false }, overrides: { "tools.execute": false },
};
export const FEATURES = {
  features: [
    { id: "telegram.help", group: "basic", command: "/help", risk: "safe", supported: true, enabled: true },
    { id: "monitoring.status", group: "monitoring", command: "/status", risk: "safe", supported: true, enabled: true },
    { id: "tools.execute", group: "future", command: "/execute", risk: "effectful", supported: false, unsupportedReason: "Remote tool execution needs a full-subject review that a chat message cannot show.", enabled: false },
    { id: "approvals.list", group: "monitoring", command: "/approvals", risk: "sensitive", supported: true, enabled: false },
    { id: "operations.stop", group: "remote", command: "/stop", risk: "effectful", supported: true, enabled: false },
  ],
  roles: { owner: ["telegram.help", "monitoring.status", "approvals.list", "operations.stop"], operator: ["telegram.help", "monitoring.status", "approvals.list"], viewer: ["telegram.help", "monitoring.status"] },
};
export const NOTIFICATIONS = {
  enabled: true,
  catalog: [{ id: "approval.pending", supported: true, security: false }, { id: "security.notice", supported: true, security: true }, { id: "agent.task", supported: false, unsupportedReason: "No source yet.", security: false }],
  accounts: [{ userId: "7000002", prefs: { events: { "approval.pending": true, "security.notice": true }, level: "standard", mode: "immediate", quietHours: null } }],
};
export const ACTIVITY = {
  entries: [
    { id: "a1", atMs: 9_900_000, type: "notification", result: "accepted", userId: "7000002", summary: "Approval waiting (read_file)" },
    { id: "a2", atMs: 9_800_000, type: "pairing.approved", result: "ok", userId: "7000002", summary: "Paired Alice" },
  ],
  nextBefore: 9_800_000,
};

/** A request double that answers by method and records every call. */
export function gatewayDouble(answers: Record<string, unknown | ((payload: Record<string, unknown>) => unknown)>): { request: (m: string, p: Record<string, unknown>) => Promise<Record<string, unknown>>; calls: { method: string; payload: Record<string, unknown> }[] } {
  const calls: { method: string; payload: Record<string, unknown> }[] = [];
  return {
    calls,
    request: async (method, payload) => {
      calls.push({ method, payload });
      if (!(method in answers)) throw new Error(`unexpected gateway method ${method}`);
      const a = answers[method];
      const r = typeof a === "function" ? (a as (p: Record<string, unknown>) => unknown)(payload) : a;
      if (r instanceof Error) throw r;
      return r as Record<string, unknown>;
    },
  };
}
