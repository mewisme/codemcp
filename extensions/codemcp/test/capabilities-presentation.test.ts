import { describe, expect, it } from "vitest";
import { definitionKey, parseItems, parseLocks, readItems, parseSnapshot, parseToolPage, safeTarget, type CapTool } from "../src/ui/capabilities-model.js";
import type { Block } from "../src/ui/presentation/blocks.js";
import { freshView, pageOf, type ViewState } from "../src/ui/presentation/pages.js";
import type { UiState } from "../src/ui/models.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { applyUi, knownTarget } from "../src/ui/presentation/targets.js";
import { CAP_TABS } from "../src/ui/presentation/capabilities-page.js";
import { visible } from "../src/ui/escape.js";
import { rawDefinition, rawServer, rawSnapshot } from "./support/capabilities.js";
import { state } from "./support/ui-state.js";

const snapshot = (over: Record<string, unknown> = {}) => parseSnapshot(rawSnapshot(over))!;
const st = (over: Record<string, unknown> = {}) => state({ capSnapshot: snapshot(over) });
const flat = (bs: Block[]): Block[] => bs.flatMap((b) => (b.t === "split" ? [b, ...flat(b.primary), ...flat(b.detail)] : [b]));
const page = (s: UiState, over: Partial<ViewState> = {}) => pageOf("capabilities", s, { ...freshView(), capTab: "servers", ...over });
const actions = (bs: Block[]): string[] => flat(bs).flatMap((b) => (b.t === "buttons" ? [...b.items, ...(b.menu ?? [])].map((x) => x.action ?? "") : []));

it("tells apart a skill two folders define, on Definitions and on Skills", () => {
  const skill = (root: number, rootName: string) => ({ name: "build", description: "Builds", scope: "project", root, rootName, location: "x", shadows: [], userInvocable: true, disableModelInvocation: false });
  const s = state({ capSnapshot: snapshot(), skills: { list: [skill(0, "api"), skill(1, "web")], problems: [] } });
  for (const p of [page(s, { capTab: "definitions" }), pageOf("tools.skills", s, freshView())]) {
    const rows = flat(p.blocks).flatMap((b) => (b.t === "rows" && b.label === "Skills" ? b.items : []));
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);
    expect(rows.map((r) => r.text)).toEqual([expect.stringContaining("api"), expect.stringContaining("web")]);
  }
});

describe("a hostile snapshot", () => {
  it("drops entries that are not the contract's and counts them", () => {
    const s = snapshot({
      servers: [rawServer(), rawServer({ alias: "../x" }), rawServer({ alias: "b", health: "pwned" }), rawServer({ alias: "c", source: { scope: "project", path: "../../etc/passwd" } }), null, "x"],
      definitions: [rawDefinition(), rawDefinition({ kind: "script" }), rawDefinition({ name: "A B" })],
    });
    expect(s.servers.map((x) => x.alias)).toEqual(["docs"]);
    expect(s.definitions).toHaveLength(1);
    expect(s.dropped).toBe(7);
  });

  it("rejects an answer that is not a snapshot at all", () => {
    for (const raw of [null, [], {}, { revision: 1, servers: [] }, { revision: "r", servers: "x" }]) expect(parseSnapshot(raw)).toBeUndefined();
  });

  it("removes control and direction characters and bounds texts", () => {
    const s = snapshot({ servers: [rawServer({ reason: `bad\u202e\u0007 ${"x".repeat(5000)}` })] });
    // eslint-disable-next-line no-control-regex
    expect(s.servers[0]!.reason).not.toMatch(/[\u0000-\u001f\u202e]/);
    expect(s.servers[0]!.reason!.length).toBeLessThanOrEqual(300);
  });

  it("bounds tool schemas and refuses unusable tool names", () => {
    const tool = { origin: "upstream", visible: true, exposed: "mcp__docs_a", original: "a", alias: "docs", description: "d", category: "read", inputSchema: { big: "y".repeat(50_000) } };
    const out = parseToolPage({ tools: [tool, { ...tool, exposed: "has space" }] })!;
    expect(out.tools).toHaveLength(1);
    expect(out.tools[0]!.schema.length).toBeLessThan(8100);
  });
});

describe("a diagnostic's link", () => {
  it("goes to the server whose pointer it is, never to one whose id is only a prefix", () => {
    const server = (id: string): Record<string, unknown> => rawServer({ id, alias: id, source: { scope: "project", root: 0, path: ".agents/mcp.json", pointer: `/servers/${id}` } });
    const at = (pointer: string): Record<string, unknown> => ({ severity: "error", code: "invalid", message: pointer, path: ".agents/mcp.json", pointer });
    const s = st({ servers: [server("web"), server("web-2")], diagnostics: [at("/servers/web_2"), at("/servers/web-2"), at("/servers/web/url")] });
    const rows = flat(page(s, { capTab: "diagnostics" }).blocks).flatMap((b) => (b.t === "rows" ? b.items : []));
    expect(rows.map((r) => r.go?.target)).toEqual([undefined, "web-2", "web"]);
  });
});

describe("no secret reaches the page", () => {
  it("masks credentials a target could carry", () => {
    expect(safeTarget("https://user:pa55@host.example/x?token=abc123&q=1")).not.toMatch(/pa55|abc123|user/);
    expect(safeTarget("npx server --api-key sk-abcdefghijklmnopqrstuvwxyz")).not.toContain("sk-abc");
  });

  it("keeps them out of every tab, even when the gateway sends them", () => {
    const s = st({ servers: [rawServer({ target: "https://u:hunter2@h.example/?key=zzz9secret", reason: "Authorization: Bearer abcdefabcdefabcdefabcdefabcdefabcdef", auth: { type: "bearer", credential: "configured", secret: "LEAK1", credentialRef: "work" }, secret: "LEAK2" })] });
    for (const capTab of CAP_TABS) {
      const text = JSON.stringify(page(s, { capTab, capSelected: "docs" }));
      expect(text, capTab).not.toMatch(/hunter2|zzz9secret|abcdefabcdefabcdef|LEAK/);
    }
  });
});

describe("the server details", () => {
  it("offers trust, not connect, for an untrusted definition", () => {
    const got = actions(page(st({ servers: [rawServer({ trust: "untrusted", health: "stopped" })] })).blocks);
    expect(got).toContain("capabilities.server.trust");
    expect(got).not.toContain("capabilities.server.connect");
  });

  it("offers connect once trusted and disconnect once connected", () => {
    expect(actions(page(st({ servers: [rawServer({ health: "stopped" })] })).blocks)).toContain("capabilities.server.connect");
    const ready = actions(page(st()).blocks);
    expect(ready).toContain("capabilities.server.disconnect");
    expect(ready).not.toContain("capabilities.server.connect");
  });

  it("tells the person to update an incompatible server and offers no fallback", () => {
    const blocks = flat(page(st({ servers: [rawServer({ health: "incompatible" })] })).blocks);
    expect(blocks.some((b) => b.t === "banner" && b.text?.includes("2026-07-28") === true)).toBe(true);
  });

  it("offers authorization for an OAuth server without a token and no secret entry", () => {
    const got = actions(page(st({ servers: [rawServer({ health: "authRequired", auth: { type: "oauth", credential: "missing" } })] })).blocks);
    expect(got).toContain("capabilities.server.authorize");
    expect(got).not.toContain("capabilities.server.setCredential");
  });

  it("says a saved credential the gateway does not have yet is not sent", () => {
    const s = state({ capSnapshot: snapshot(), capSecrets: { saved: ["docs"], issues: [] } });
    expect(JSON.stringify(page(s))).toContain("saved, not sent yet");
  });
});

describe("targets from the page", () => {
  it("accepts only servers and definitions that exist now", () => {
    const s = st();
    expect(knownTarget("capServer", "codemcp.capabilities.removeServer", "docs", s)).toBe(true);
    expect(knownTarget("capServer", "codemcp.capabilities.removeServer", "gone", s)).toBe(false);
    expect(knownTarget("capDefinition", "codemcp.capabilities.trustDefinition", definitionKey(s.capSnapshot!.definitions[0]!), s)).toBe(true);
    expect(applyUi("capabilities-select", "gone", s, freshView())).toBeUndefined();
    expect(applyUi("capabilities-tab", "nope", s, freshView())).toBeUndefined();
  });

  it("refuses a command button without its target", () => {
    expect(decodeWebviewMessage({ type: "action", action: "capabilities.server.trust" })).toBeUndefined();
    expect(decodeWebviewMessage({ type: "action", action: "capabilities.server.add" })).toBeDefined();
  });
});

describe("the tool search", () => {
  it("filters by name and description", () => {
    const tools = [{ exposed: "mcp__docs_search", original: "search", alias: "docs", origin: "upstream" as const, visible: true, description: "Find pages", category: "read", schema: "", annotations: "" }, { exposed: "mcp__docs_write", original: "write", alias: "docs", origin: "upstream" as const, visible: false, hiddenBy: "profile" as const, description: "Change a page", category: "network", schema: "", annotations: "" }];
    const s = state({ capSnapshot: snapshot(), capTools: { tools, partial: false } });
    const rows = (capQuery: string) => page(s, { capTab: "tools", capQuery }).blocks.flatMap((b) => (b.t === "rows" ? b.items.map((r) => r.title) : []));
    expect(rows("")).toHaveLength(2);
    expect(rows("CHANGE")).toEqual(["mcp__docs_write"]);
  });
});

describe("the tools list", () => {
  const tool = (i: number, over: Partial<CapTool> = {}): CapTool => ({ exposed: `t${i}`, original: "", alias: "", origin: "native", visible: true, description: "", category: "read", schema: "", annotations: "", ...over });
  const rows = (s: UiState, view: ViewState) => flat(pageOf("capabilities", s, view).blocks).flatMap((b) => (b.t === "rows" ? b.items : []));
  const tools = [...Array.from({ length: 130 }, (_, i) => tool(i)), tool(900, { origin: "custom", visible: false, hiddenBy: "profile" })];
  const s = state({ capSnapshot: snapshot({ profile: { active: "quiet", byPrincipal: {}, principals: [], available: ["quiet"] }, definitions: [rawDefinition({ kind: "profile", name: "quiet", exposed: undefined, trust: undefined })] }), capTools: { tools, partial: false } });
  const start: ViewState = { ...freshView(), capTab: "tools" };

  it("pages past one hundred and starts a new search or filter at the first page", () => {
    expect(rows(s, start)).toHaveLength(100);
    const second = applyUi("capabilities-page", "tools:1", s, start)!;
    expect(rows(s, second).map((r) => r.title)).toContain("t900");
    expect(rows(s, second)).toHaveLength(31);
    expect(rows(s, { ...second, capQuery: "t" })).toHaveLength(100);
    expect(rows(s, applyUi("capabilities-filter", "origin:native", s, second)!)[0]!.title).toBe("t0");
  });

  it("filters by origin and visibility, shows both, and links a hidden tool to its profile", () => {
    expect(rows(s, start)[0]!.status?.label).toBe("Offered");
    const hidden = rows(s, applyUi("capabilities-filter", "visibility:hidden", s, start)!);
    expect(hidden.map((r) => r.title)).toEqual(["t900"]);
    expect(rows(s, applyUi("capabilities-filter", "origin:custom", s, start)!).map((r) => r.title)).toEqual(["t900"]);
    const go = hidden[0]!.buttons![0]!;
    expect(applyUi("capabilities-definition", go.target, s, start)).toMatchObject({ capTab: "profiles", capSelected: go.target });
    expect(applyUi("capabilities-filter", "origin:nope", s, start)).toBeUndefined();
    for (const [action, target] of [["ui.capabilities.filter", "origin:custom"], ["ui.capabilities.page", "tools:next"]]) expect(decodeWebviewMessage({ type: "action", action, target })).toBeDefined();
  });
});

describe("profiles by caller", () => {
  it("chooses per row and repeats neither the choice in the header nor the default above the list", () => {
    const p = page(st(), { capTab: "profiles" });
    expect(JSON.stringify(p.head ?? {})).not.toContain("selectProfile");
    expect(flat(p.blocks).some((b) => b.t === "status")).toBe(false);
    expect(actions(p.blocks)).not.toContain("capabilities.profile.select");
    expect(flat(p.blocks).flatMap((b) => (b.t === "rows" ? b.items.flatMap((r) => r.buttons ?? []) : [])).some((b) => b.action === "capabilities.profile.forCaller")).toBe(true);
  });
});

describe("what the server offers and what the lockfile says", () => {
  it("shows prompts, resources and the locked version of the selected server, with secrets masked", () => {
    const items = parseItems({
      prompts: [{ alias: "docs", original: "summarize", description: "Sum up", arguments: [{ name: "topic", required: true }, { name: "tone", required: false }] }],
      resources: [{ alias: "docs", original: "https://u:hunter2@h.example/r", name: "Readme", mimeType: "text/plain" }, { alias: "other", original: "file:///x", name: "not-mine" }],
      templates: [],
    })!;
    const locks = parseLocks([{ path: ".agents/capabilities.lock.json", root: 0, content: JSON.stringify({ entries: { "mcpServer:docs": { definitionDigest: `sha256:${"b".repeat(64)}`, package: { name: "docs-mcp", version: "4.0.0" } } } }) }]);
    const s = state({ capSnapshot: snapshot({ servers: [rawServer({ root: 0, counts: { tools: 0, resources: 1, prompts: 1 } })] }), capItems: items, capSecrets: { saved: [], issues: [], locks } });
    const text = JSON.stringify(page(s, { capSelected: "docs" }));
    expect(text).toContain("summarize");
    expect(text).toContain("topic, tone?");
    expect(text).toContain("Readme");
    expect(text).not.toMatch(/hunter2|not-mine/);
    expect(text).toContain("docs-mcp@4.0.0");
    expect(text).toContain("differs from the definition");
  });

  it("reads prompts and resources from every page the gateway answers with", async () => {
    const resource = (i: number) => ({ alias: "docs", original: `file:///${i}`, name: `r${i}` });
    const pages: Record<string, unknown> = {
      first: { prompts: [{ alias: "docs", original: "greet" }], resources: [resource(0)], templates: [], nextCursor: "a" },
      a: { prompts: [], resources: [resource(1)], templates: [], nextCursor: "b" },
      b: { prompts: [], resources: [resource(2)], templates: [{ alias: "docs", uriTemplate: "codemcp://mcp/docs/t1/{x}", name: "t" }] },
    };
    const read = await readItems(async (_method, p) => pages[typeof p["cursor"] === "string" ? p["cursor"] : "first"]);
    expect(read?.prompts.map((p) => p.name)).toEqual(["greet"]);
    expect(read?.resources.map((r) => r.name)).toEqual(["r0", "r1", "r2", "t"]);
    expect(read?.partial).toBe(false);
    expect(await readItems(async (_method, p) => (p["cursor"] === undefined ? pages["first"] : {}))).toBeUndefined();
  });

  it("stops at a bound when the pages never end, and says that more exist", async () => {
    let asked = 0;
    const read = await readItems(async () => ({ prompts: [], resources: [{ alias: "docs", original: `file:///${asked++}`, name: "r" }], templates: [], nextCursor: String(asked) }));
    expect(asked).toBeLessThanOrEqual(64);
    const s = state({ capSnapshot: snapshot({ servers: [rawServer({ counts: { tools: 0, resources: 500, prompts: 0 } })] }), capItems: read! });
    const text = JSON.stringify(page(s, { capSelected: "docs" }));
    expect(text).toContain("Resources · 500");
    expect(text).toContain(`Showing ${asked}.`);
    expect(text).not.toContain("Prompts ·");
  });
});

describe("the overview", () => {
  it("lists what needs the person and goes to it", () => {
    const s = st({ servers: [rawServer({ trust: "changed" }), rawServer({ id: "ok", alias: "ok" })], definitions: [rawDefinition({ kind: "plugin", name: "lint", exposed: undefined, state: "disabled", trust: undefined })] });
    const rows = flat(page(s, { capTab: "overview" }).blocks).flatMap((b) => (b.t === "rows" ? b.items : []));
    expect(rows.map((r) => r.title)).toEqual(["docs"]);
    expect(applyUi("capabilities-select", rows[0]!.go!.target!, s, { ...freshView(), capSelected: "docs" })).toMatchObject({ capTab: "servers", capSelected: "docs" });
  });

  it("says that the infrastructure is off", () => {
    const s = state({ capSnapshot: snapshot(), capSecrets: { saved: [], issues: [], enabled: false } });
    for (const capTab of CAP_TABS) expect(flat(page(s, { capTab }).blocks).some((b) => b.t === "banner" && b.title === "Capabilities are off"), capTab).toBe(true);
  });

  it("is one notice where nothing is listed, without empty lists, and Add and Import only in the head", () => {
    const s = state({ capSnapshot: snapshot({ servers: [], definitions: [], diagnostics: [] }), capSecrets: { saved: [], issues: [], enabled: false } });
    for (const capTab of CAP_TABS.filter((tab) => tab !== "tools")) {
      const shown = page(s, { capTab });
      expect(shown.blocks.map((b) => b.t), capTab).toEqual(["filters", "banner"]);
    }
    const servers = page(s);
    expect(flat(servers.blocks).flatMap((b) => (b.t === "banner" ? b.actions ?? [] : [])).map((b) => b.action)).toEqual(["capabilities.openSetting"]);
    expect(servers.head?.buttons?.map((b) => b.action)).toEqual(["capabilities.server.add", "capabilities.server.import"]);
  });

  describe("with nothing configured", () => {
    const nothing = (over: Partial<UiState> = {}, extra: Record<string, unknown> = {}): UiState => state({ capSnapshot: snapshot({ servers: [], definitions: [], diagnostics: [], ...extra }), capSecrets: { saved: [], issues: [], enabled: true }, ...over });
    const offers = (s: UiState, capTab: ViewState["capTab"]): string[] | undefined => {
      const list = page(s, { capTab }).blocks.find((b) => b.t === "list");
      return list?.t === "list" && list.empty?.title === "Capabilities not configured" ? (list.empty.actions ?? []).map((b) => b.action ?? "") : undefined;
    };
    const titles = (s: UiState): string[] => flat(page(s, { capTab: "overview" }).blocks).flatMap((b) => (b.t === "rows" ? b.items.map((r) => r.title) : []));

    it("is one actionable empty state on Overview and Servers, with no healthy claim and no second Add", () => {
      for (const capTab of ["overview", "servers"] as const) {
        const shown = page(nothing(), { capTab });
        expect(shown.blocks.map((b) => b.t), capTab).toEqual(["filters", "list"]);
        expect(offers(nothing(), capTab)).toEqual(["capabilities.server.import", "capabilities.server.add"]);
        expect(shown.head?.buttons, capTab).toBeUndefined();
      }
    });

    it("is not claimed while disabled, loading or failed", () => {
      const off = nothing({ capSecrets: { saved: [], issues: [], enabled: false } });
      const loading = state({});
      const failed = state({ capSnapshotError: "gateway gone" });
      const stale = nothing({ capSnapshotError: "gateway gone" });
      for (const s of [off, loading, failed, stale]) for (const capTab of ["overview", "servers"] as const) {
        expect(offers(s, capTab)).toBeUndefined();
        expect(JSON.stringify(page(s, { capTab }).blocks)).not.toContain("Nothing needs attention");
      }
      for (const s of [failed, stale]) expect(page(s, { capTab: "overview" }).blocks.map((b) => b.t)).toEqual(["filters", "banner"]);
    });

    it("gives way to the warnings", () => {
      const warned = nothing({}, { diagnostics: [{ severity: "warning", code: "shadowed", message: "m", path: ".agents/mcp.json" }] });
      const issue = nothing({ capSecrets: { saved: [], issues: [{ alias: "docs", why: "locked" }], enabled: true } });
      const dropped = nothing({}, { servers: [null] });
      for (const s of [warned, issue, dropped]) {
        expect(offers(s, "overview")).toBeUndefined();
        expect(offers(s, "servers")).toBeUndefined();
        expect(titles(s).length).toBeGreaterThan(0);
      }
    });

    it("gives way to the overview once there is data", () => {
      for (const s of [nothing({}, { servers: [rawServer()] }), nothing({}, { definitions: [rawDefinition()] })]) {
        expect(offers(s, "overview")).toBeUndefined();
        expect(page(s, { capTab: "overview" }).blocks.some((b) => b.t === "table")).toBe(true);
      }
    });
  });

  it("reaches every item that needs attention past the first page", () => {
    const servers = Array.from({ length: 120 }, (_, i) => rawServer({ id: `s${i}`, alias: `s${i}`, trust: "changed" }));
    const s = st({ servers, definitions: [] });
    let view: ViewState = { ...freshView(), capTab: "overview" };
    const titles: string[] = [];
    const pager = (at: ViewState, label: string): string => flat(pageOf("capabilities", s, at).blocks).flatMap((b) => (b.t === "buttons" ? b.items : [])).find((b) => b.label === label)!.target!;
    for (;;) {
      titles.push(...flat(pageOf("capabilities", s, view).blocks).flatMap((b) => (b.t === "rows" ? b.items.map((r) => r.title) : [])));
      if (titles.length >= 120) break;
      view = applyUi("capabilities-page", pager(view, "Next"), s, view)!;
    }
    expect(titles).toEqual(servers.map((x) => x["alias"]));
    // A stored page past the end (the list shrank) shows the last one, and Previous leaves it at once.
    const stale: ViewState = { ...view, capAttentionPage: 7 };
    expect(applyUi("capabilities-page", pager(stale, "Previous"), s, stale)!.capAttentionPage).toBe(1);
  });

  it("says that the filters match nothing instead of asking to connect a server", () => {
    const s = st();
    s.capTools = { tools: [{ exposed: "read", original: "read", origin: "core", category: "read", visible: true, description: "" }], partial: false } as never;
    const empty = (view: Partial<ViewState>): string[] => flat(page(s, { capTab: "tools", ...view }).blocks).flatMap((b) => (b.t === "rows" && b.items.length === 0 ? [b.empty!.title] : []));
    expect(empty({ capQuery: "zzz" })).toEqual(["No tool matches"]);
    s.capTools = { tools: [], partial: false };
    expect(empty({ capQuery: "zzz" })).toEqual(["No tools"]);
  });

  it("offers to enable a session disabled server again, not the file's switch", () => {
    // What the gateway sends: the session overlay resolves as "disabled".
    const got = actions(page(st({ servers: [rawServer({ state: "disabled", health: "stopped", sessionDisabled: true })] })).blocks);
    expect(got).toContain("capabilities.server.sessionEnable");
    for (const hidden of ["connect", "enable", "disable"]) expect(got).not.toContain(`capabilities.server.${hidden}`);
  });
});

describe("text that could hide or reorder", () => {
  it("shows every character the gateway refuses, and keeps tabs and line ends", () => {
    for (const c of ["\u00ad", "\u061c", "\u180e", "\u200b", "\u2028", "\u2029", "\u202e", "\u2060", "\u2064", "\u2066", "\ufeff", "\u0085", "\r"]) expect(visible(`a${c}b`)).toMatch(/^a⟦U\+[0-9A-F]{4}⟧b$/);
    expect(visible("a\tb\r\nc\n")).toBe("a\tb\r\nc\n");
  });
});
