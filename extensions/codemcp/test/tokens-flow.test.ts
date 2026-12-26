import { describe, expect, it, vi } from "vitest";
import { TokensFlow } from "../src/ui/tokens-flow.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { freshView, pageOf } from "../src/ui/presentation/pages.js";
import { shellOf } from "../src/ui/presentation/shell.js";
import { freshTokensView, type TokensView } from "../src/ui/presentation/tokens-page.js";
import type { Block, Item } from "../src/ui/presentation/blocks.js";
import { parseTokenList, type TokenList } from "../src/ui/tokens.js";
import type { TokenSave } from "../src/ui/tokens-messages.js";
import { state } from "./support/ui-state.js";

const NOW = 1_900_000_000_000;
const DAY = 86_400_000;
const SECRET = `cmcp_0123456789abcdef_${"f".repeat(64)}`;

const token = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "tkn_00000000000a7d2a", name: "VS Code local", masked: "cmcp_00000000000a7d2a_••••", scopes: ["read"], connections: ["local"],
  createdAtUnixMs: NOW - DAY, expiresAtUnixMs: NOW + 14 * DAY, revokedAtUnixMs: null, lastUsedAtUnixMs: null, status: "active",
  effective: { local: ["read"], remote: [], named: [] }, ...over,
});
const list = (tokens: unknown[] = [token()], over: Record<string, unknown> = {}): TokenList => parseTokenList({
  tokens, nowUnixMs: NOW, scopes: ["read", "write", "execute", "network", "control"],
  limits: { local: ["read", "write", "execute", "network", "control"], remote: ["read"], named: ["read"] },
  workspace: { active: true, mode: "ask", denied: [], ask: ["execute"] }, localHttp: { enabled: true, url: "http://127.0.0.1:1/mcp", auth: "bearer" },
  legacy: { accepted: true, lastUsedAtUnixMs: null }, storageError: null, ...over,
})!;

function flow(current: TokenList = list(), answers: boolean[] = []) {
  const calls: [string, Record<string, unknown>][] = [];
  const revealed: string[] = [];
  const confirm = vi.fn<(title: string, detail: string, button: string) => Promise<boolean>>(async () => answers.shift() ?? true);
  const f = new TokensFlow({
    gateway: async (method, payload) => { calls.push([method, payload]); return method === "tokens.create" ? { token: token({ name: payload["name"] }), secret: SECRET } : {}; },
    confirm, reveal: async (_name, secret) => { revealed.push(secret); }, list: () => current, now: () => NOW,
  });
  return { f, calls, revealed, confirm };
}

const save = (over: Partial<TokenSave> = {}): TokenSave => ({ type: "token.save", name: "CI review", scopes: ["read"], connections: ["local"], expiry: { preset: "24h" }, ...over });
const creating: TokensView = { filter: "all", editor: { key: "new:1", attempt: 0 } };
const editing: TokensView = { filter: "all", editor: { key: "e", id: "tkn_00000000000a7d2a", attempt: 0 } };

const page = (tokens: TokenList, view: TokensView = freshTokensView()) => pageOf("authentication", state({ tokens }), { ...freshView(), authTab: "tokens", tokens: view });
const items = (blocks: Block[]): Item[] => blocks.flatMap((b) => (b.t === "list" ? b.items : []));

describe("creating a token", () => {
  it("defaults the form to read-only for the local connection", () => {
    const editor = page(list(), creating).blocks.find((b) => b.t === "tokenEditor");
    expect(editor).toMatchObject({ editor: { scopes: ["read"], connections: ["local"] } });
  });

  it("sends the choices, reveals the secret once and keeps it out of everything the pages hold", async () => {
    const { f, calls, revealed } = flow();
    const view = await f.save(save(), creating);
    expect(calls).toEqual([["tokens.create", { name: "CI review", scopes: ["read"], connections: ["local"], expiry: { preset: "24h" } }]]);
    expect(revealed).toEqual([SECRET]);
    expect(view.editor).toBeUndefined();
    const st = state({ tokens: list() });
    const held = JSON.stringify([view, st, page(list(), view), shellOf(st, "authentication")]);
    expect(held).not.toContain(SECRET);
    expect(held).not.toContain("f".repeat(64));
  });

  it.each<[string, Partial<TokenSave>]>([
    ["no name", { name: "   " }],
    ["a control character in the name", { name: "a\u0007b" }],
    ["no permission", { scopes: [] }],
    ["an unknown permission", { scopes: ["read", "admin"] }],
    ["no connection", { connections: [] }],
    ["a past expiry", { expiry: { atUnixMs: NOW - 1 } }],
    ["an expiry over a year away", { expiry: { atUnixMs: NOW + 400 * DAY } }],
    ["no right the connection allows", { scopes: ["write"], connections: ["remote"] }],
  ])("refuses %s without calling the gateway", async (_what, over) => {
    const { f, calls, revealed } = flow();
    const view = await f.save(save(over), creating);
    expect(view.editor?.error).toBeTruthy();
    expect(view.editor?.attempt).toBe(1);
    expect(calls).toEqual([]);
    expect(revealed).toEqual([]);
  });

  it("keeps the form open with the gateway's reason", async () => {
    const f = new TokensFlow({ gateway: async () => { throw new Error("too_many: limit reached"); }, confirm: async () => true, reveal: async () => undefined, list: () => list(), now: () => NOW });
    expect((await f.save(save(), creating)).editor?.error).toMatch(/limit/i);
  });
});

describe("editing a token", () => {
  it.each<[string, Partial<TokenSave>]>([
    ["a new permission", { scopes: ["read", "write"] }],
    ["a new connection", { connections: ["local", "remote"] }],
    ["a later expiry", { expiry: { preset: "30d" } }],
  ])("asks before %s and does nothing when declined", async (_what, over) => {
    const declined = flow(list(), [false]);
    const view = await declined.f.save(save({ id: "tkn_00000000000a7d2a", expiry: null, ...over }), editing);
    expect(declined.confirm).toHaveBeenCalledOnce();
    expect(declined.calls).toEqual([]);
    expect(view.editor).toMatchObject({ attempt: 1 });

    const accepted = flow();
    await accepted.f.save(save({ id: "tkn_00000000000a7d2a", expiry: null, ...over }), editing);
    expect(accepted.calls[0]?.[1]).toMatchObject({ id: "tkn_00000000000a7d2a", confirmExpansion: true });
  });

  it("applies a rename or a reduction without asking", async () => {
    const { f, calls, confirm } = flow(list([token({ scopes: ["read", "write"] })]));
    await f.save(save({ id: "tkn_00000000000a7d2a", name: "Renamed", expiry: { preset: "24h" } }), editing);
    expect(confirm).not.toHaveBeenCalled();
    expect(calls[0]?.[1]).not.toHaveProperty("confirmExpansion");
    expect(calls[0]?.[1]).toMatchObject({ name: "Renamed", scopes: ["read"] });
  });
});

describe("lifecycle", () => {
  const tokens = list([
    token(),
    token({ id: "tkn_00000000000019f0", name: "Test runner", status: "expired", expiresAtUnixMs: NOW - DAY, effective: { local: [], remote: [], named: [] } }),
    token({ id: "tkn_000000000000dead", name: "Old", status: "revoked", revokedAtUnixMs: NOW - DAY, effective: { local: [], remote: [], named: [] } }),
  ]);
  const acts = (i: Item) => [i.actions?.map((a) => a.action), i.menu?.map((a) => a.action) ?? []];

  it("offers only what each status allows, with a masked id", () => {
    const shown = items(page(tokens).blocks);
    expect(shown.map(acts)).toEqual([[["ui.tokens.edit"], ["ui.tokens.revoke"]], [["ui.tokens.delete"], ["ui.tokens.edit"]], [["ui.tokens.delete"], []]]);
    expect(shown[0]?.meta?.[0]).toBe("…7d2a");
  });

  it("filters by status", () => {
    expect(items(page(tokens, { filter: "expired" }).blocks).map((i) => i.title)).toEqual(["Test runner"]);
  });

  it("revokes only after a yes and refuses to delete a token that still works", async () => {
    const no = flow(tokens, [false]);
    await no.f.act("ui.tokens.revoke", "tkn_00000000000a7d2a", freshTokensView());
    expect(no.calls).toEqual([]);
    const yes = flow(tokens);
    await yes.f.act("ui.tokens.revoke", "tkn_00000000000a7d2a", freshTokensView());
    expect(await yes.f.act("ui.tokens.delete", "tkn_00000000000a7d2a", freshTokensView())).toBeUndefined();
    expect(yes.calls).toEqual([["tokens.revoke", { id: "tkn_00000000000a7d2a" }]]);
  });

  it("disables the system token without a local replacement only after a second yes", async () => {
    const stop = flow(list([]), [true, false]);
    await stop.f.act("ui.tokens.legacy", "disable", freshTokensView());
    expect(stop.calls).toEqual([]);
    const go = flow(list([]));
    await go.f.act("ui.tokens.legacy", "disable", freshTokensView());
    expect(go.confirm).toHaveBeenCalledTimes(2);
    expect(go.calls).toEqual([["tokens.legacy.configure", { accepted: false, confirm: true, allowNoReplacement: true }]]);
  });
});

describe("the form's message", () => {
  it("is decoded strictly", () => {
    expect(decodeWebviewMessage(save())).toEqual(save());
    expect(decodeWebviewMessage(save({ expiry: null }))).toBeDefined();
    expect(decodeWebviewMessage({ ...save(), secret: "x" })).toBeUndefined();
    expect(decodeWebviewMessage({ ...save(), id: "nope" })).toBeUndefined();
    expect(decodeWebviewMessage({ ...save(), expiry: { preset: "1y" } })).toBeUndefined();
  });
});
