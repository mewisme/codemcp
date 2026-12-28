// Design Review 06, Control Center side: drafts told apart and placed under the tabs (06), the saved row found and a
// filtered token shown once (11), and multiline text that commands can type and keeps while the page is hidden (P3).
import { describe, expect, it, vi } from "vitest";
import type { DialogHostMessage } from "../src/ui/dialog-types.js";
import { PageDialogs, type DialogSurface } from "../src/ui/page-dialogs.js";
import { ControlCenter, pageHtml } from "../src/ui/control-center.js";
import { draftBlocks, placeDrafts } from "../src/ui/editors/drafts-block.js";
import type { DraftSummary } from "../src/ui/editors/service.js";
import type { Block, Item } from "../src/ui/presentation/blocks.js";
import { freshView, pageOf, type ViewState } from "../src/ui/presentation/pages.js";
import { savedRow } from "../src/ui/presentation/saved-row.js";
import { modelWire } from "../src/ui/presentation/wire-ids.js";
import { parseTokenList } from "../src/ui/tokens.js";

import { state } from "./support/ui-state.js";

const host = vi.hoisted(() => ({
  visible: true,
  posted: [] as unknown[],
  receive: undefined as undefined | ((m: unknown) => void),
  viewState: undefined as undefined | (() => void),
  inputBoxes: 0,
}));
vi.mock("vscode", () => {
  const disposable = { dispose() {} };
  const uri = (path: string) => ({ path, toString: () => path });
  return {
    Uri: { joinPath: (_: unknown, ...p: string[]) => uri(p.join("/")) },
    ViewColumn: { Active: -1 },
    workspace: { getConfiguration: () => ({ get: (_: string, d: unknown) => d }) },
    ColorThemeKind: { HighContrast: 3, HighContrastLight: 4 },
    env: { language: "en", clipboard: { writeText: async () => undefined } },
    window: {
      activeColorTheme: { kind: 2 },
      onDidChangeActiveColorTheme: () => disposable,
      showInputBox: async () => { host.inputBoxes++; return "one line"; },
      createWebviewPanel: () => ({
        get visible() { return host.visible; },
        title: "",
        reveal: () => { host.visible = true; },
        dispose: () => undefined,
        onDidDispose: () => disposable,
        onDidChangeViewState: (f: () => void) => { host.viewState = f; return disposable; },
        webview: {
          cspSource: "x", html: "", asWebviewUri: (u: unknown) => u,
          postMessage: async (m: unknown) => { host.posted.push(m); return true; },
          onDidReceiveMessage: (f: (m: unknown) => void) => { host.receive = f; return disposable; },
        },
      }),
    },
  };
});
const tick = (): Promise<void> => new Promise((r) => { setImmediate(r); });
type Open = Extract<DialogHostMessage, { type: "dialog.open" }>;
const isOpen = (m: unknown): m is Open => (m as { type?: string }).type === "dialog.open";

describe("multiline text from a command (P3)", () => {
  it("is asked on the Control Center, keeps what was typed while hidden, and never uses the one-line input box", async () => {
    const center = new ControlCenter({
      store: { watch: () => ({ set() {}, dispose() {} }), onDidChange: () => ({ dispose() {} }), fetch: async () => undefined, state: () => state() },
      extensionUri: {}, log: () => undefined, forms: { resolve: async () => undefined },
      editors: { draftsFor: () => [], allDrafts: () => [] }, telegram: { pairing: () => undefined, watchPairing: () => ({ dispose() {} }) },
    } as never);
    const answer = center.askText({ title: "Reply", prompt: "Paste it", multiline: true });
    await tick();
    expect(host.posted.filter(isOpen)).toHaveLength(0);
    host.receive!({ type: "ready" });
    await tick();
    const first = host.posted.find(isOpen)!;
    expect(first).toMatchObject({ kind: "input", multiline: true, keep: true });

    host.receive!({ type: "dialog.edit", id: first.id, value: "line one\nline two" });
    host.visible = false; host.viewState!();
    host.posted.length = 0;
    host.visible = true; host.viewState!();
    host.receive!({ type: "ready" });
    await tick();
    expect(host.posted.find(isOpen)).toMatchObject({ id: first.id, value: "line one\nline two" });
    host.receive!({ type: "dialog.input", id: first.id, value: "line one\nline two" });
    await expect(answer).resolves.toBe("line one\nline two");
    expect(host.inputBoxes).toBe(0);
  });

  it("refuses a secret and a confirmation when the page is hidden, and never marks a secret as kept", async () => {
    const posted: DialogHostMessage[] = [];
    const dialogs = new PageDialogs({ post: (m) => { posted.push(m); }, visible: () => true, native: {} as DialogSurface, copy: async () => undefined, keepText: true });
    const key = dialogs.surface.input({ title: "API key", prompt: "", password: true });
    await tick();
    expect(posted[0]).not.toHaveProperty("keep");
    dialogs.hide();
    await expect(key).resolves.toBeUndefined();
    const yes = dialogs.surface.confirm("Remove?", "", "Remove");
    await tick();
    dialogs.hide();
    await expect(yes).resolves.toBe(false);
  });
});

describe("add account from the Command Palette", () => {
  it("asks label and limit in one dialog on the Control Center, not in input boxes", async () => {
    host.posted.length = 0;
    host.visible = true;
    const center = new ControlCenter({
      store: { watch: () => ({ set() {}, dispose() {} }), onDidChange: () => ({ dispose() {} }), fetch: async () => undefined, state: () => state() },
      extensionUri: {}, log: () => undefined, forms: { resolve: async () => undefined },
      editors: { draftsFor: () => [], allDrafts: () => [] }, telegram: { pairing: () => undefined, watchPairing: () => ({ dispose() {} }) },
    } as never);
    const answer = center.askFields({ title: "Add account", prompt: "", fields: [{ label: "Label", value: "" }, { label: "Limit", value: "1" }] });
    await tick();
    host.receive!({ type: "ready" });
    await tick();
    const open = host.posted.find(isOpen)!;
    expect(open).toMatchObject({ kind: "fields", fields: [{ label: "Label" }, { label: "Limit" }] });
    host.receive!({ type: "dialog.fields", id: open.id, values: ["work", "2"] });
    await expect(answer).resolves.toEqual(["work", "2"]);
    expect(host.inputBoxes).toBe(0);
  });
});

describe("a new account dialog on a hidden page", () => {
  it("is asked again with what was typed", async () => {
    const posted: DialogHostMessage[] = [];
    const dialogs = new PageDialogs({ post: (m) => { posted.push(m); }, visible: () => true, native: {} as DialogSurface, copy: async () => undefined, keepText: true });
    const answer = dialogs.surface.fields!({ title: "Add account", prompt: "", fields: [{ label: "Label", value: "" }, { label: "Limit", value: "1" }] });
    await tick();
    const id = (posted[0] as Open).id;
    dialogs.answer({ type: "dialog.edit", id, field: 0, value: "work" });
    dialogs.hide();
    dialogs.resume();
    expect(posted.at(-1)).toMatchObject({ id, kind: "fields", keep: true, fields: [{ label: "Label", value: "work" }, { label: "Limit", value: "1" }] });
    dialogs.answer({ type: "dialog.fields", id, values: ["work", "1"] });
    await expect(answer).resolves.toEqual(["work", "1"]);
  });
});

describe("a token listed once", () => {
  it("is forgotten when its tab is left", () => {
    const center = new ControlCenter({
      store: { watch: () => ({ set() {}, dispose() {} }), onDidChange: () => ({ dispose() {} }), fetch: async () => undefined, state: () => state() },
      extensionUri: {}, log: () => undefined, forms: { resolve: async () => undefined },
      editors: { draftsFor: () => [], allDrafts: () => [] }, telegram: { pairing: () => undefined, watchPairing: () => ({ dispose() {} }) },
    } as never);
    center.open("authentication", "tokens");
    const once = (): void => { center["view"] = { ...center["view"], tokens: { filter: "revoked", saved: { id: "t1", show: true } } }; };
    once();
    void center.receive({ type: "navigate", route: "overview" });
    expect(center["view"].tokens).toEqual({ filter: "revoked" });
    once();
    center.open("authentication", "ids");
    expect(center["view"].tokens.saved).toBeUndefined();
  });
});

describe("drafts on the page (06)", () => {
  const draft = (over: Partial<DraftSummary>): DraftSummary => ({ id: "aaaa1111", kind: "bearer", title: "Add Bearer token", open: false, expiresAt: 600_000, route: "authentication", tab: "tokens", ...over });
  const rowsOf = (blocks: Block[]) => blocks.flatMap((b) => (b.t === "rows" ? b.items : []));

  it("shows technical ids only on drafts that would otherwise look the same", () => {
    const named = draft({ name: "CI", target: "tok_1" });
    const list = (all: DraftSummary[]) => rowsOf(draftBlocks(all, all, 0)).map((r) => r.text!);
    const [alone, other] = list([named, draft({ id: "bbbb2222" })]);
    expect(alone).not.toMatch(/tok_1|#/);
    expect(other).not.toContain("#");
    // The target is enough where it differs; the code appears only when it does not.
    const byTarget = list([draft({ target: "ep-a" }), draft({ id: "bbbb2222", target: "ep-b" })]);
    expect(byTarget[0]).toContain("ep-a");
    expect(byTarget.join()).not.toContain("#");
    const byCode = list([draft({}), draft({ id: "bbbb2222" })]);
    expect(byCode[0]).toContain("#aaaa");
    expect(byCode[1]).toContain("#bbbb");
  });

  it("lists every draft of the window 15 at a time, and offers that list from a page holding none", () => {
    const all = Array.from({ length: 17 }, (_, i) => draft({ id: `id${String(i).padStart(6, "0")}` }));
    expect(draftBlocks([], all, 0)).toMatchObject([{ t: "heading", link: { action: "ui.editor.drafts", target: "0" } }]);
    expect(rowsOf(draftBlocks([], all, 0, 0))).toHaveLength(15);
    expect(rowsOf(draftBlocks([], all, 0, 1))).toHaveLength(2);
    // The last page emptied by a discard falls back to the one before.
    expect(rowsOf(draftBlocks([], all.slice(0, 15), 0, 1))).toHaveLength(15);
  });

  it("goes below the tab strip, which stays where it was", () => {
    const blocks: Block[] = [{ t: "filters", label: "Sections", tabs: true, items: [] }, { t: "text", text: "body" }];
    placeDrafts(blocks, draftBlocks([draft({})], [draft({})], 0));
    expect(blocks.map((b) => b.t)).toEqual(["filters", "heading", "rows", "text"]);
  });
});

describe("the saved row (11)", () => {
  const NOW = 1_900_000_000_000;
  const list = parseTokenList({
    tokens: [{ id: "tkn_00000000000a7d2a", name: "New one", masked: "cmcp_00000000000a7d2a_••••", scopes: ["read"], connections: ["local"], createdAtUnixMs: NOW, expiresAtUnixMs: NOW + 86_400_000 * 14, revokedAtUnixMs: null, lastUsedAtUnixMs: null, status: "active", effective: { local: ["read"], remote: [], named: [] } }],
    nowUnixMs: NOW, scopes: ["read", "write", "execute", "network", "control"], limits: { local: ["read"], remote: ["read"], named: ["read"] },
    workspace: { active: true, mode: "ask", denied: [], ask: [] }, localHttp: { enabled: true, url: "http://127.0.0.1:1/mcp", auth: "bearer" },
    legacy: { accepted: false, lastUsedAtUnixMs: null }, storageError: null,
  })!;
  const rowId = "token.tkn_00000000000a7d2a";
  const listed = (view: ViewState) => pageOf("authentication", state({ tokens: list }), view).blocks.flatMap((b): Item[] => (b.t === "list" ? b.items : []));

  it("announces a token the filter hides and lists it once without changing the filter", () => {
    const view = freshView();
    const found = savedRow({ route: "authentication", tab: "tokens", id: "tkn_00000000000a7d2a" }, state({ tokens: list }), { ...view, tokens: { filter: "revoked" } })!;
    expect(found.row).toBe(rowId);
    const filtered = { ...view, ...found.view };
    expect(filtered.tokens.filter).toBe("revoked");
    expect(listed(filtered)).toHaveLength(0);
    expect(pageOf("authentication", state({ tokens: list }), filtered).blocks).toContainEqual(expect.objectContaining({ t: "banner", actions: [expect.objectContaining({ action: "ui.tokens.showSaved" })] }));
    expect(listed({ ...filtered, tokens: { ...filtered.tokens, saved: { id: "tkn_00000000000a7d2a", show: true } } }).map((i) => i.id)).toEqual([rowId]);
  });

  it("maps a saved model to its row and opens its profile", () => {
    const st = state({ endpoints: { endpoints: [{ id: "e1", models: [{ id: "m1" }] }] } } as never);
    const found = savedRow({ route: "subagent", tab: "models", id: modelWire("e1", "m1") }, st, freshView());
    expect(found).toMatchObject({ row: "model.m1", view: { subagentTab: "models", endpointsView: { id: "e1" } } });
    expect(savedRow({ route: "subagent", tab: "models", id: "gone" }, st, freshView())).toBeUndefined();
  });
});

describe("a route an earlier version stored", () => {
  it("opens a page that exists", async () => {
    for (const route of ["agents", "managed", "managed.detail", "backends"]) {
      host.posted.length = 0;
      let receive: ((m: unknown) => void) | undefined;
      const nothing = { dispose() {} };
      const center = new ControlCenter({
        store: { watch: () => ({ set() {}, dispose() {} }), onDidChange: () => nothing, fetch: async () => undefined, state: () => state() },
        extensionUri: {}, log: () => undefined, forms: { resolve: async () => undefined },
        editors: { draftsFor: () => [], allDrafts: () => [] }, telegram: { pairing: () => undefined, watchPairing: () => nothing },
      } as never);
      await center.deserializeWebviewPanel({
        visible: true, title: "", onDidDispose: () => nothing, onDidChangeViewState: () => nothing,
        webview: { cspSource: "x", html: "", asWebviewUri: (u: unknown) => u, postMessage: async (m: unknown) => { host.posted.push(m); return true; }, onDidReceiveMessage: (f: (m: unknown) => void) => { receive = f; return nothing; } },
      } as never, { route });
      receive!({ type: "ready" });
      await tick();
      expect(JSON.stringify(host.posted), route).toContain('"route":"overview","title"');
    }
  });
});

describe("the tab a page is shown in", () => {
  const nothing = { dispose() {} };
  const rig = (trace: object = {}, kind?: "detail") => {
    const center = new ControlCenter({
      store: { watch: () => ({ set() {}, dispose() {} }), onDidChange: () => nothing, fetch: async () => undefined, state: () => state() },
      extensionUri: {}, log: () => undefined, forms: { resolve: async () => undefined }, trace,
      editors: { draftsFor: () => [], allDrafts: () => [] }, telegram: { pairing: () => undefined, watchPairing: () => nothing },
    } as never, kind);
    host.visible = true;
    host.posted.length = 0;
    return center;
  };
  const oldTab = () => {
    let disposed = 0;
    return {
      gone: () => disposed,
      panel: {
        visible: true, title: "", reveal: () => undefined, dispose: () => { disposed++; }, onDidDispose: () => nothing, onDidChangeViewState: () => nothing,
        webview: { cspSource: "x", html: "", asWebviewUri: (u: unknown) => u, postMessage: async (m: unknown) => { host.posted.push(m); return true; }, onDidReceiveMessage: () => nothing },
      } as never,
    };
  };
  const pages = (): { route: string; visit: number }[] => host.posted.flatMap((m) => ((m as { type: string }).type === "state" ? [(m as { page: { route: string; visit: number } }).page] : []));

  it("keeps its section when an older tab is restored beside it, and closes the older one", async () => {
    const center = rig();
    center.open("authentication");
    const old = oldTab();
    await center.deserializeWebviewPanel(old.panel, { route: "diagnostics" });
    host.posted.length = 0;
    host.receive!({ type: "ready" });
    await tick();
    expect(old.gone()).toBe(1);
    expect(pages().map((p) => p.route)).toEqual(["authentication"]);
  });

  it("restores the saved section when no tab is open", async () => {
    const center = rig();
    const old = oldTab();
    await center.deserializeWebviewPanel(old.panel, { route: "diagnostics" });
    center.open();
    await tick();
    expect(old.gone()).toBe(0);
    expect(pages().at(-1)?.route).toBe("diagnostics");
  });

  it("counts each time a page is asked for, also the one already shown, and no redraw", async () => {
    const center = rig();
    center.open("overview");
    await center.receive({ type: "ready" });
    await tick();
    const first = pages().at(-1)!.visit;
    await center.receive({ type: "ready" });
    await tick();
    expect(pages().at(-1)!.visit).toBe(first);
    await center.receive({ type: "navigate", route: "overview" });
    await tick();
    expect(pages().at(-1)).toMatchObject({ route: "overview", visit: first + 1 });
  });

  it("tells a known form that its save was refused, and nothing about an unknown one", async () => {
    const center = rig();
    center.open("settings");
    host.posted.length = 0;
    const save = { type: "form.submit", schemaVersion: 1, revision: "r", mode: "all", changes: { nope: { base: "0", value: 1e10 } } };
    await center.receive({ ...save, formId: "settings.logs" });
    await center.receive({ ...save, formId: "settings.unknown" });
    const answers = host.posted.filter((m) => (m as { type: string }).type === "form.result");
    expect(answers).toEqual([expect.objectContaining({ formId: "settings.logs", ok: false, applied: [], fieldErrors: {} })]);
    expect(center.counters().ccDropped).toBe(2);
  });

  it("shows only a call on the details tab, and closing it stops following that call", () => {
    const calls: unknown[] = [];
    const detail = rig({ open: (id: string) => calls.push(["open", id]), select: (id: unknown) => calls.push(["select", id]), view: () => ({ rows: [] }) }, "detail");
    detail.open("tools.call", "span1");
    detail.open("overview", "x");
    detail.dispose();
    expect(calls).toEqual([["open", "span1"], ["select", undefined]]);
  });

  it("is not marked busy: what is drawn into it later, notices included, would be too", () => {
    const uri = (...p: string[]) => p.join("/") as never;
    expect(pageHtml({ cspSource: "x", asWebviewUri: (u: unknown) => u } as never, uri, "N")).not.toContain("aria-busy");
  });
});
