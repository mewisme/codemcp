// The whole path of a What's New button: the block the host draws, the page message, the decoder, the Control Center, the
// registered command and the redrawn page. Only `vscode` and the editor-owned stores are doubles.
import { beforeEach, describe, expect, it, vi } from "vitest";

const editor = vi.hoisted(() => ({
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  ran: [] as unknown[][],
  posted: [] as { type: string; page?: { blocks: unknown[] } }[],
}));

vi.mock("vscode", () => {
  const disposable = { dispose: () => undefined };
  const uri = { toString: () => "file:///ext" };
  const webview = { cspSource: "csp:", html: "", options: {}, asWebviewUri: () => uri, onDidReceiveMessage: () => disposable, postMessage: (m: never) => { editor.posted.push(m); return Promise.resolve(true); } };
  return {
    commands: {
      registerCommand: (id: string, fn: (...args: unknown[]) => unknown) => { editor.commands.set(id, fn); return disposable; },
      executeCommand: (...args: unknown[]) => { editor.ran.push(args); return Promise.resolve(); },
    },
    window: {
      createWebviewPanel: () => ({ webview, visible: true, title: "", reveal: () => undefined, dispose: () => undefined, onDidDispose: () => disposable, onDidChangeViewState: () => disposable }),
      showInformationMessage: () => Promise.resolve(undefined),
      activeColorTheme: { kind: 1 },
      onDidChangeActiveColorTheme: () => disposable,
    },
    env: { language: "en", openExternal: (u: unknown) => { editor.ran.push(["openExternal", String(u)]); return Promise.resolve(true); }, clipboard: { writeText: () => Promise.resolve() } },
    ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
    Uri: { joinPath: () => uri, parse: (s: string) => s },
    ViewColumn: { Active: -1 },
    workspace: { getConfiguration: () => ({ get: (_k: string, fallback?: unknown) => fallback, inspect: () => undefined }), onDidChangeConfiguration: () => disposable, workspaceFolders: [] },
    ThemeIcon: class {},
    EventEmitter: class { event = () => disposable; fire() {} dispose() {} },
  };
});

import { RELEASES } from "../src/releases.js";
import { ControlCenter, type ControlCenterDeps } from "../src/ui/control-center.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { WhatsNew, type WhatsNewStore } from "../src/ui/whats-new.js";
import { registerWhatsNew } from "../src/ui/whats-new-vscode.js";
import { snap, state } from "./support/ui-state.js";

const release = RELEASES.find((r) => r.version === "0.5.0")!;
const DONE = "codemcp.whatsNew.done";

interface Press { label: string; action: string; target: string }
interface Drawn { id: string; status?: { label: string }; button?: Press; go?: unknown }

/** Every button of the newest page, and every row, however deeply a block nests them. */
function drawn(): { buttons: Press[]; rows: Map<string, Drawn>; headings: string[] } {
  const page = editor.posted.filter((m) => m.type === "state").at(-1)!.page!;
  const buttons: Press[] = [];
  const rows = new Map<string, Drawn>();
  const headings: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v !== "object" || v === null) return;
    const o = v as Record<string, unknown>;
    if (typeof o["action"] === "string" && typeof o["target"] === "string") buttons.push(o as unknown as Press);
    if (typeof o["id"] === "string" && typeof o["title"] === "string") rows.set(o["id"], o as unknown as Drawn);
    if (o["t"] === "heading") headings.push(o["text"] as string);
    for (const child of Object.values(o)) walk(child);
  };
  walk(page.blocks);
  return { buttons, rows, headings };
}

function setup(seed: Record<string, unknown> = {}) {
  const data = new Map<string, unknown>(Object.entries({ "codemcp.whatsNew.lastVersion": "0.4.0", ...seed }));
  const gate = { write: (): Promise<void> => Promise.resolve(), writes: 0 };
  const store: WhatsNewStore = {
    get: <T>(k: string) => data.get(k) as T | undefined,
    update: async (k, v) => { if (k === DONE) { gate.writes++; await gate.write(); } data.set(k, v); },
  };
  const whatsNew = new WhatsNew({ store, version: "0.5.0", hadStorage: true, releases: RELEASES });
  let clients = [{ principal: "oauth:abc123", label: "ChatGPT", fingerprint: "f" }, { principal: "access:me@example.com", label: "CI", fingerprint: "f" }];
  const ui = () => state({ snapshot: snap({ whatsNew: whatsNew.view(), mcp: { actual: { clients, contacts: [] } } as never }) });
  const listeners: (() => void)[] = [];
  const cc = new ControlCenter({
    store: { state: ui, fetch: async () => undefined, watch: () => ({ set: () => undefined, dispose: () => undefined }), onDidChange: (fn: () => void) => { listeners.push(fn); return { dispose: () => undefined }; } },
    extensionUri: {}, log: () => undefined,
    run: (command: string, ...args: unknown[]) => Promise.resolve(editor.commands.get(command)!(...args)),
    telegram: { pairing: () => undefined, watchPairing: () => ({ dispose: () => undefined }) },
    forms: { resolve: async () => undefined }, trace: { view: () => undefined }, editors: { draftsFor: () => [], allDrafts: () => [] },
  } as unknown as ControlCenterDeps);
  whatsNew.onDidChange(() => { for (const l of listeners) l(); });
  registerWhatsNew({ whatsNew, version: "0.5.0", repository: "https://example.invalid/repo", log: () => undefined, dismissClient: async (p) => { clients = clients.filter((c) => c.principal !== p); } });
  cc.open("whatsNew");
  return { cc, data, gate, whatsNew };
}

const press = (cc: ControlCenter, b: Press): Promise<void> => cc.receive({ type: "action", action: b.action, target: b.target });
const rowOf = (id: string): Drawn => drawn().rows.get(`release.0.5.0/${id}`)!;
const ready = () => vi.waitFor(() => expect(drawn().rows.size).toBeGreaterThan(0));

beforeEach(() => { editor.commands.clear(); editor.ran.length = 0; editor.posted.length = 0; });

describe("What's New actions through the page protocol", () => {
  it("marks every 0.5.0 action done and undoes it, keeping the stored keys and counts", async () => {
    const { cc, data } = setup();
    await ready();
    const total = release.actions.length;
    expect(drawn().headings[0]).toMatch(new RegExp(`${total + 2}$`)); // two stale clients count too
    for (const a of release.actions) await press(cc, rowOf(a.id).button!);
    await vi.waitFor(() => { for (const a of release.actions) expect(rowOf(a.id).button?.action).toBe("release.undo"); });
    expect(cc.counters().ccDropped).toBe(0);
    expect(data.get(DONE)).toEqual(release.actions.map((a) => `0.5.0/${a.id}`));
    expect(drawn().headings.some((h) => h.endsWith(`· ${total}`))).toBe(true);

    await press(cc, rowOf(release.actions[0]!.id).button!);
    await vi.waitFor(() => expect(rowOf(release.actions[0]!.id).button?.action).toBe("release.done"));
    expect(data.get(DONE)).toEqual(release.actions.slice(1).map((a) => `0.5.0/${a.id}`));
  });

  it("restores done actions when the window reopens", async () => {
    setup({ [DONE]: ["0.5.0/mcp-mode"] });
    await ready();
    expect(rowOf("mcp-mode").button?.action).toBe("release.undo");
  });

  it("runs every release.run button, including the lead card's after its action is done", async () => {
    const { cc } = setup({ [DONE]: ["0.5.0/mcp-mode"] });
    await ready();
    const buttons = new Map<string, unknown>(drawn().buttons.filter((b) => b.action === "release.run").map((b) => [b.target, b]));
    const goes = release.actions.map((a) => rowOf(a.id).go as Press | undefined).filter((g) => g?.action === "release.run");
    expect(goes).toHaveLength(release.actions.filter((a) => a.type === "openSetting" || a.type === "openDoc").length);
    for (const b of buttons.values()) await press(cc, b as Press);
    expect(cc.counters().ccDropped).toBe(0);
    expect(editor.ran).toContainEqual(["workbench.action.openSettings", "codemcp.mcp.mode"]);
    expect(editor.ran).toContainEqual(["openExternal", "https://example.invalid/repo/blob/v0.5.0-vsc/docs/reference/mcp-modes.md"]);
  });

  it("refuses targets that are not a release action on screen", async () => {
    const { cc, data } = setup();
    await ready();
    for (const target of ["0.5.0/mcp-mode", "workbench.action.quit", "0.5.0:mcp mode", "0.5.0:../x"]) {
      expect(decodeWebviewMessage({ type: "action", action: "release.done", target }), target).toBeUndefined();
    }
    await press(cc, { label: "", action: "release.done", target: "9.9.9:mcp-mode" });
    await press(cc, { label: "", action: "release.done", target: "0.5.0:unknown" });
    expect(data.get(DONE)).toBeUndefined();
  });

  it("shows pending, moves a row only once stored, ignores repeat clicks and keeps concurrent ones", async () => {
    const { cc, data, gate } = setup();
    await ready();
    const release1: (() => void)[] = [];
    gate.write = () => new Promise<void>((resolve) => release1.push(resolve));
    const [first, second] = release.actions.map((a) => rowOf(a.id).button!);
    const running = [press(cc, first!), press(cc, first!), press(cc, second!)];
    await vi.waitFor(() => expect(rowOf(release.actions[1]!.id).button).toBeUndefined());
    expect(rowOf(release.actions[0]!.id)).toMatchObject({ status: { label: "Saving…" } });
    expect(rowOf(release.actions[0]!.id).button).toBeUndefined();
    await vi.waitFor(() => expect(release1.length).toBeGreaterThan(0));
    release1.shift()!();
    await vi.waitFor(() => expect(release1.length).toBeGreaterThan(0));
    release1.shift()!();
    await Promise.all(running);
    expect(data.get(DONE)).toEqual(release.actions.slice(0, 2).map((a) => `0.5.0/${a.id}`));
    expect(gate.writes).toBe(2);
  });

  it("keeps a row open with Retry when storing fails", async () => {
    const { cc, data, gate } = setup();
    await ready();
    gate.write = () => Promise.reject(new Error("disk full"));
    await press(cc, rowOf("mcp-mode").button!);
    await vi.waitFor(() => expect(rowOf("mcp-mode")).toMatchObject({ status: { label: "Not saved" }, button: { label: "Retry", action: "release.done" } }));
    gate.write = () => Promise.resolve();
    await press(cc, rowOf("mcp-mode").button!);
    await vi.waitFor(() => expect(rowOf("mcp-mode").button?.action).toBe("release.undo"));
    expect(data.get(DONE)).toEqual(["0.5.0/mcp-mode"]);
  });
});

describe("stale client dismissal", () => {
  it("dismisses only the chosen client through mcp.clientDismiss", async () => {
    const { cc } = setup();
    await ready();
    const button = drawn().rows.get("client.access:me@example.com")!.button!;
    expect(button.action).toBe("mcp.clientDismiss");
    await press(cc, button);
    await vi.waitFor(() => expect(drawn().rows.has("client.access:me@example.com")).toBe(false));
    expect(drawn().rows.has("client.oauth:abc123")).toBe(true);
    expect(cc.counters().ccDropped).toBe(0);
  });
});
