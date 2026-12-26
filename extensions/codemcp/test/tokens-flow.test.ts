import { describe, expect, it, vi } from "vitest";
import { TokensFlow } from "../src/ui/tokens-flow.js";
import { freshView, pageOf } from "../src/ui/presentation/pages.js";
import { freshTokensView, type TokensView } from "../src/ui/presentation/tokens-page.js";
import type { Block, Item } from "../src/ui/presentation/blocks.js";
import { parseTokenList, type TokenList } from "../src/ui/tokens.js";
import { state } from "./support/ui-state.js";

const NOW = 1_900_000_000_000;
const DAY = 86_400_000;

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
  const opened: (string | undefined)[] = [];
  const confirm = vi.fn<(title: string, detail: string, button: string) => Promise<boolean>>(async () => answers.shift() ?? true);
  const f = new TokensFlow({
    gateway: async (method, payload) => { calls.push([method, payload]); return {}; },
    confirm, open: async (id) => { opened.push(id); }, list: () => current,
  });
  return { f, calls, opened, confirm };
}

const page = (tokens: TokenList, view: TokensView = freshTokensView()) => pageOf("authentication", state({ tokens }), { ...freshView(), authTab: "tokens", tokens: view });
const items = (blocks: Block[]): Item[] => blocks.flatMap((b) => (b.t === "list" ? b.items : []));

describe("opening the form editor", () => {
  it("opens a new token or the one asked for, and no form for a revoked or unknown one", async () => {
    const { f, calls, opened } = flow(list([token(), token({ id: "tkn_000000000000dead", status: "revoked", revokedAtUnixMs: NOW - DAY })]));
    await f.act("ui.tokens.new", undefined, freshTokensView());
    await f.act("ui.tokens.edit", "tkn_00000000000a7d2a", freshTokensView());
    expect(await f.act("ui.tokens.edit", "tkn_000000000000dead", freshTokensView())).toBeUndefined();
    expect(await f.act("ui.tokens.edit", "tkn_0000000000000000", freshTokensView())).toBeUndefined();
    expect(opened).toEqual([undefined, "tkn_00000000000a7d2a"]);
    expect(calls).toEqual([]);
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
