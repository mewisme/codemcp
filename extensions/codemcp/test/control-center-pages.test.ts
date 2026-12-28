// What the Control Center asks for and where its buttons lead: a choice that opens another section loads that section's facts,
// and a page button of the details tab opens the page in the Control Center itself.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { controlCenters, ControlCenter } from "../src/ui/control-center.js";
import { definitionKey, parseSnapshot } from "../src/ui/capabilities-model.js";
import type { UiState } from "../src/ui/models.js";
import type { Topic } from "../src/ui/presentation/store.js";
import { rawServer, rawSnapshot } from "./support/capabilities.js";
import { state } from "./support/ui-state.js";

const host = vi.hoisted(() => ({ posted: [] as { panel: string; message: unknown }[] }));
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
      createWebviewPanel: (type: string) => ({
        visible: true, title: "", reveal: () => undefined, dispose: () => undefined, onDidDispose: () => disposable, onDidChangeViewState: () => disposable,
        webview: { cspSource: "x", html: "", asWebviewUri: (u: unknown) => u, onDidReceiveMessage: () => disposable, postMessage: async (message: unknown) => { host.posted.push({ panel: type, message }); return true; } },
      }),
    },
  };
});

function deps(st: UiState) {
  const watched: Topic[][] = [];
  const fetched: Topic[][] = [];
  return {
    watched, fetched,
    d: {
      store: { watch: (topics: Topic[]) => { watched.push(topics); return { set: (next: Topic[]) => { watched.push(next); }, dispose() {} }; }, onDidChange: () => ({ dispose() {} }), fetch: async (topics: Topic[]) => { fetched.push(topics); }, state: () => st },
      extensionUri: {}, log: () => undefined, forms: { resolve: async () => undefined }, trace: { open: () => undefined, select: () => undefined },
      editors: { draftsFor: () => [], allDrafts: () => [] }, telegram: { pairing: () => undefined, watchPairing: () => ({ dispose() {} }) },
    } as never,
  };
}
const settle = async (): Promise<void> => { for (let i = 0; i < 5; i++) await new Promise((r) => { setImmediate(r); }); };
beforeEach(() => { host.posted.length = 0; });

describe("choosing a capability from another section", () => {
  const open = () => {
    const facts = deps(state({ capSnapshot: parseSnapshot(rawSnapshot())! }));
    const center = new ControlCenter(facts.d);
    center.open("capabilities");
    facts.watched.length = 0;
    facts.fetched.length = 0;
    return { ...facts, center };
  };

  it("loads and watches the tools and items of the server", async () => {
    const { center, watched, fetched } = open();
    await center.receive({ type: "action", action: "ui.capabilities.select", target: String(rawServer()["alias"]) });
    expect(center["view"].capTab).toBe("servers");
    expect(watched.at(-1)).toEqual(expect.arrayContaining(["capSnapshot", "capTools", "capItems"]));
    expect(fetched).toEqual([expect.arrayContaining(["capTools", "capItems"])]);
  });

  it("asks for nothing more when the choice needs the same facts", async () => {
    const { center, watched, fetched } = open();
    const target = String(rawServer()["alias"]);
    await center.receive({ type: "action", action: "ui.capabilities.select", target });
    watched.length = 0;
    fetched.length = 0;
    await center.receive({ type: "action", action: "ui.capabilities.select", target });
    expect(center["view"].capSelected).toBeUndefined();
    expect([...watched, ...fetched]).toEqual([]);
  });

  it("drops to the facts of the definition's own section", async () => {
    const { center, watched } = open();
    await center.receive({ type: "action", action: "ui.capabilities.select", target: String(rawServer()["alias"]) });
    await center.receive({ type: "action", action: "ui.capabilities.definition", target: definitionKey(parseSnapshot(rawSnapshot())!.definitions[0]!) });
    expect(center["view"].capTab).not.toBe("servers");
    expect(watched.at(-1)).not.toContain("capTools");
  });
});

describe("a page button in the details tab", () => {
  it("opens the page in the Control Center and leaves the details as they are", async () => {
    const { center, detail } = controlCenters(deps(state()).d);
    detail.open("tools.call", "span-0001");
    await settle();
    host.posted.length = 0;
    await detail.receive({ type: "navigate", route: "operations" });
    expect(center.counters().ccOpen).toBe(1);
    await center.receive({ type: "ready" });
    await settle();
    expect(center["route"]).toBe("operations");
    expect(host.posted.map((p) => p.message)).toEqual([expect.objectContaining({ type: "state", page: expect.objectContaining({ route: "operations" }) })]);
    expect(detail["route"]).toBe("tools.call");
  });
});
