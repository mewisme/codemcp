import { describe, expect, it } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import { CONSENT, GRANT, STATUS } from "./support/oauth.js";
import { identityLabel, issuerWouldChange, parseClientList, parseConsentRequest, parseCreatedClient, parseDeletedClient, parseGrantPage, parseOAuthStatus, parseOAuthTest, scopeInfo, validatePublicUrl } from "../src/ui/oauth.js";

describe("oauth.status parser", () => {
  it("accepts the contract shape", () => {
    expect(parseOAuthStatus(STATUS)).toMatchObject({ enabled: true, state: "ready", mcpUrl: "https://mcp.example.com/mcp", grants: { active: 1, total: 2 } });
  });
  it("accepts a not-configured gateway that sends nulls for what it does not have yet", () => {
    expect(parseOAuthStatus({ ...STATUS, enabled: false, state: "not_configured", issuer: null, mcpUrl: null, publicHost: null, localOriginUrl: null, port: null })).toMatchObject({ issuer: "", mcpUrl: "", port: null });
  });
  it.each([
    ["an unknown state", { ...STATUS, state: "great" }],
    ["a non-boolean flag", { ...STATUS, enabled: "yes" }],
    ["a negative count", { ...STATUS, pendingConsents: -1 }],
    ["a URL with a query (a token could hide there)", { ...STATUS, mcpUrl: "https://mcp.example.com/mcp?token=abc" }],
    ["a URL with credentials", { ...STATUS, issuer: "https://user:pw@mcp.example.com" }],
    ["a javascript: URL", { ...STATUS, mcpUrl: "javascript:alert(1)" }],
    ["an oversized string", { ...STATUS, publicHost: "a".repeat(300) }],
    ["a bad scope token", { ...STATUS, scopesOffered: ["read", "<script>"] }],
    ["an array instead of an object", []],
    ["null", null],
  ])("rejects %s", (_, raw) => { expect(parseOAuthStatus(raw)).toBeUndefined(); });
  it("keeps the error and self-test only when well formed", () => {
    expect(parseOAuthStatus({ ...STATUS, error: { code: "tls", message: "no" }, lastSelfTest: { at: 5, ok: false } })).toMatchObject({ error: { code: "tls" }, lastSelfTest: { ok: false } });
    expect(parseOAuthStatus({ ...STATUS, error: { code: 1 } })).toBeUndefined();
    expect(parseOAuthStatus({ ...STATUS, lastSelfTest: { at: "x", ok: true } })).toBeUndefined();
  });
});

describe("oauth.grants and oauth.test parsers", () => {
  it("drops unreadable rows and counts them, never half-shows one", () => {
    const page = parseGrantPage({ grants: [GRANT, { ...GRANT, id: "bad id!" }, { ...GRANT, id: "g-2", status: "weird" }, { ...GRANT, id: "g-3", scopes: "read" }, "x"], total: 9 }, 20);
    expect(page?.grants.map((g) => g.id)).toEqual(["g-1"]);
    expect(page).toMatchObject({ total: 9, offset: 20, dropped: 4 });
  });
  it("rejects an unreadable envelope and hostile sizes", () => {
    expect(parseGrantPage({ grants: "x", total: 1 }, 0)).toBeUndefined();
    expect(parseGrantPage({ grants: [], total: -2 }, 0)).toBeUndefined();
    expect(parseGrantPage({ grants: Array.from({ length: 501 }, () => GRANT), total: 501 }, 0)).toBeUndefined();
  });
  it("parses the self-test as words and booleans", () => {
    expect(parseOAuthTest({ ok: false, checks: [{ id: "metadata.reachable", ok: false, detail: "HTTP 502", key: "oauth.reachable_error", params: { error: "HTTP 502" } }, { id: "pkce", ok: true }] })).toEqual({ ok: false, checks: [{ id: "metadata.reachable", ok: false, detail: "HTTP 502", key: "oauth.reachable_error", params: { error: "HTTP 502" } }, { id: "pkce", ok: true, detail: "", key: "", params: {} }] });
    expect(parseOAuthTest({ ok: true, checks: [{ id: "has space", ok: true }] })).toBeUndefined();
    expect(parseOAuthTest({ ok: "true", checks: [] })).toBeUndefined();
  });
});

const CLIENT = { clientId: "cm_app_abc123", name: "Gemini", redirectUris: ["https://gemini.example/callback"], createdMs: 5 };

describe("owner-created client parsers", () => {
  it("reads the list and drops and counts rows it cannot read", () => {
    expect(parseClientList({ clients: [CLIENT, { ...CLIENT, clientId: "bad id!" }, { ...CLIENT, name: "" }, { ...CLIENT, redirectUris: "x" }, "x"] })).toEqual({ clients: [CLIENT], dropped: 4 });
    expect(parseClientList({ clients: "x" })).toBeUndefined();
    expect(parseClientList(null)).toBeUndefined();
  });
  it("ignores a secret that a list row should never carry", () => {
    expect(JSON.stringify(parseClientList({ clients: [{ ...CLIENT, clientSecret: "SECRET_LISTED" }] }))).not.toContain("SECRET_LISTED");
  });
  it("reads a created client with its secret and rejects a missing or empty secret", () => {
    expect(parseCreatedClient({ client: CLIENT, clientSecret: "s3cret" })).toEqual({ client: CLIENT, clientSecret: "s3cret" });
    expect(parseCreatedClient({ client: CLIENT })).toBeUndefined();
    expect(parseCreatedClient({ client: CLIENT, clientSecret: "" })).toBeUndefined();
    expect(parseCreatedClient({ client: { ...CLIENT, clientId: 4 }, clientSecret: "x" })).toBeUndefined();
  });
  it("reads the delete answer strictly", () => {
    expect(parseDeletedClient({ deleted: true, revoked: 2 })).toEqual({ deleted: true, revoked: 2 });
    expect(parseDeletedClient({ deleted: "yes", revoked: 2 })).toBeUndefined();
    expect(parseDeletedClient({ deleted: true, revoked: -1 })).toBeUndefined();
  });
});

describe("ui.oauth.consent parser", () => {
  it("reads the contract and ignores fields it does not know (a code or token field never reaches the page)", () => {
    const r = parseConsentRequest({ ...CONSENT, authorizationCode: "SECRETCODE", accessToken: "SECRETACCESS" });
    expect(r.consentId).toBe("consent-1234");
    expect(JSON.stringify(r)).not.toMatch(/SECRETCODE|SECRETACCESS/);
  });
  it.each([
    ["no decision token", { ...CONSENT, decisionToken: undefined }],
    ["a decision token with markup", { ...CONSENT, decisionToken: "<b>" }],
    ["an unknown identity", { ...CONSENT, client: { ...CONSENT.client, identity: "trusted" } }],
    ["a string scope list", { ...CONSENT, scopesRequested: "read" }],
    ["a negative generation", { ...CONSENT, generation: -1 }],
    ["an empty workspace identity", { ...CONSENT, workspaceIdentity: "" }],
    ["a non-boolean loopback", { ...CONSENT, redirectLoopback: "no" }],
    ["a huge client name", { ...CONSENT, client: { ...CONSENT.client, display: "x".repeat(10_000) } }],
  ])("rejects %s with InvalidRequest", (_, raw) => {
    expect(() => parseConsentRequest(raw)).toThrow(ProtocolError);
  });
});

describe("words and validation", () => {
  it("labels identity honestly and flags execute and control as high", () => {
    expect(identityLabel("cimd", "acme.example")).toBe("Verified document at acme.example");
    expect(identityLabel("dynamic", "")).toBe("Unverified (dynamic registration)");
    expect(identityLabel("known", "")).toBe("Known client");
    expect(["read", "write", "execute", "network", "control"].map((s) => scopeInfo(s).high)).toEqual([false, false, true, false, true]);
    expect(scopeInfo("admin").high).toBe(true);
  });
  it("accepts an https origin only, like the gateway", () => {
    expect(validatePublicUrl(" https://mcp.example.com/ ")).toEqual({ ok: true, origin: "https://mcp.example.com" });
    expect(validatePublicUrl("https://mcp.example.com:8443")).toEqual({ ok: true, origin: "https://mcp.example.com:8443" });
    for (const bad of ["", "mcp.example.com", "http://mcp.example.com", "https://mcp.example.com/mcp", "https://mcp.example.com?x=1", "https://mcp.example.com#a", "https://u:p@mcp.example.com", "ftp://x", "https://"]) expect(validatePublicUrl(bad).ok, bad).toBe(false);
  });
  it("sees a different origin as an issuer change", () => {
    expect(issuerWouldChange("", "https://a.example")).toBe(false);
    expect(issuerWouldChange("https://a.example", "https://a.example")).toBe(false);
    expect(issuerWouldChange("https://a.example", "https://b.example")).toBe(true);
  });
});
