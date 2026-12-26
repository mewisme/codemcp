import { describe, expect, it, vi } from "vitest";
import { FakeAdapter } from "./support/editors.js";

const host = vi.hoisted(() => ({
  provider: undefined as never,
  folders: undefined as undefined | ((e: { removed: { uri: { toString(): string } }[] }) => void),
  opened: [] as { path: string }[],
  commands: new Map<string, () => unknown>(),
}));
vi.mock("vscode", () => {
  const disposable = { dispose() {} };
  const uri = (u: { scheme?: string; authority?: string; path: string }) => ({ scheme: "codemcp", authority: "forms", query: "", fragment: "", ...u, toString: () => u.path });
  return {
    EventEmitter: class { event = () => disposable; dispose() {} },
    Disposable: { from: (...all: { dispose(): void }[]) => ({ dispose: () => { for (const d of all) d.dispose(); } }) },
    Uri: { from: uri, joinPath: (_: unknown, ...p: string[]) => uri({ path: p.join("/") }) },
    ColorThemeKind: { HighContrast: 3, HighContrastLight: 4 },
    env: { language: "en", clipboard: { writeText: async () => undefined } },
    commands: { registerCommand: (name: string, run: () => unknown) => { host.commands.set(name, run); return disposable; }, executeCommand: async (_: string, u: { path: string }) => { host.opened.push(u); } },
    workspace: {
      getConfiguration: () => ({ get: (_: string, d: unknown) => d }),
      onDidChangeWorkspaceFolders: (f: typeof host.folders) => { host.folders = f; return disposable; },
    },
    TabInputCustom: class {},
    window: {
      tabGroups: { all: [], close: () => Promise.resolve(true) },
      activeColorTheme: { kind: 2 },
      onDidChangeActiveColorTheme: () => disposable,
      registerCustomEditorProvider: (_: string, p: never) => { host.provider = p; return disposable; },
    },
  };
});

const { registerFormEditors, parseEditorUri, editorUri } = await import("../src/ui/editors/vscode.js");

interface Provider {
  openCustomDocument(uri: unknown): { uri: unknown; dispose(): void };
  saveCustomDocument(doc: unknown): Promise<void>;
  revertCustomDocument(doc: unknown): Promise<void>;
  saveCustomDocumentAs(doc: unknown, to: unknown): Promise<void>;
  resolveCustomEditor(doc: unknown, panel: unknown): void;
}

function panel() {
  const p = {
    posted: [] as { type: string; state?: { status: string; rev: number } }[],
    disposed: false,
    send: undefined as unknown as (m: unknown) => void,
    active: true,
    visible: true,
    title: "",
    webview: {
      cspSource: "x", options: {}, html: "",
      asWebviewUri: (u: unknown) => u,
      postMessage: (m: never) => { p.posted.push(m); },
      onDidReceiveMessage: (f: (m: unknown) => void) => { p.send = f; return { dispose() {} }; },
    },
    onDidChangeViewState: () => ({ dispose() {} }),
    onDidDispose: () => ({ dispose() {} }),
    dispose: () => { p.disposed = true; },
  };
  return p;
}

const setup = () => {
  const adapter = new FakeAdapter();
  const registered = registerFormEditors({ extensionUri: editorUri("bearer", "0".repeat(24)), log: () => undefined, reveal: () => undefined, changed: () => undefined });
  registered.service.register(adapter);
  return { ...registered, adapter, provider: host.provider as unknown as Provider };
};
const flush = (): Promise<void> => new Promise((r) => { setTimeout(r, 0); });

describe("the form editor document", () => {
  it("parses only its own addresses", () => {
    const id = "0123456789abcdef01234567";
    expect(parseEditorUri(editorUri("oauth-client", id))).toEqual({ kind: "oauth-client", id });
    const good = { scheme: "codemcp", authority: "forms", path: `/bearer/${id}.cmform`, query: "", fragment: "" };
    for (const bad of [{ scheme: "file" }, { authority: "other" }, { query: "x" }, { fragment: "x" }, { path: `/bearer/${id}.cmform/x` }, { path: `/../${id}.cmform` }, { path: "/bearer/short.cmform" }]) {
      expect(parseEditorUri({ ...good, ...bad })).toBeUndefined();
    }
  });

  it("writes nothing on save, revert or save-as", async () => {
    const { provider, adapter, service } = setup();
    await service.open("bearer", { id: "one" });
    const doc = provider.openCustomDocument(host.opened.at(-1));
    const view = panel();
    provider.resolveCustomEditor(doc, view);
    view.send({ type: "editor.ready" });
    await flush();
    view.send({ type: "editor.draft", seq: 1, rev: view.posted.at(-1)!.state!.rev, draft: { name: "mine", note: "" } });
    await provider.saveCustomDocument(doc);
    await provider.revertCustomDocument(doc);
    await expect(provider.saveCustomDocumentAs(doc, {})).rejects.toThrow();
    await flush();
    expect(adapter.writes).toEqual([]);
  });

  it("shows an unknown address as gone and only lets it be closed", () => {
    const { provider, adapter } = setup();
    for (const uri of [editorUri("bearer", "f".repeat(24)), { ...editorUri("bearer", "f".repeat(24)), scheme: "file" }]) {
      const view = panel();
      provider.resolveCustomEditor(provider.openCustomDocument(uri), view);
      view.send({ type: "editor.ready" });
      expect(view.posted.at(-1)?.state?.status).toBe("gone");
      view.send({ type: "editor.submit" });
      view.send({ type: "editor.close" });
      expect(view.disposed).toBe(true);
    }
    expect(adapter.writes).toEqual([]);
  });

  it("closes an expired tab with the close shortcut", () => {
    const { provider } = setup();
    const view = panel();
    provider.resolveCustomEditor(provider.openCustomDocument(editorUri("bearer", "f".repeat(24))), view);
    void host.commands.get("codemcp.form.close")!();
    expect(view.disposed).toBe(true);
  });

  it("drops the drafts of a workspace folder that left the window", async () => {
    const { service } = setup();
    await service.open("bearer", { id: "a", root: "file:///a" });
    await service.open("bearer", { id: "b", root: "file:///b" });
    await service.open("bearer", { id: "c" });
    host.folders!({ removed: [{ uri: { toString: () => "file:///a" } }] });
    expect(service.drafts.list().map((r) => r.target.id)).toEqual(["b", "c"]);
  });
});
