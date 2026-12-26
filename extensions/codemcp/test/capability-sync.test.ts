// Watch filtering, debouncing and ordering of `capabilities.sync`.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import { CapabilitySync, SYNC_DEBOUNCE_MS, type SyncPayload } from "../src/ui/capability-sync.js";
import { watchSources, type WatchHost } from "../src/workspace/capabilities/watcher.js";

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function project(): string {
  const root = mkdtempSync(join(tmpdir(), "cm-sync-"));
  dirs.push(root);
  mkdirSync(join(root, ".cm"));
  writeFileSync(join(root, ".cm", "mcp.json"), "{}");
  return root;
}

function sync(root: string, request: (method: string, payload: Record<string, unknown>) => Promise<unknown>, log: string[] = [], enabled = true): CapabilitySync {
  return new CapabilitySync({ request, roots: () => [{ index: 0, name: "p", path: root }], trusted: () => false, enabled: () => enabled, globalDir: () => ({ dir: undefined, label: "~/.cm" }), log: (l) => log.push(l) });
}

describe("CapabilitySync", () => {
  it("sends no definition when the capability infrastructure is off", async () => {
    const sent: SyncPayload[] = [];
    await sync(project(), async (_, payload) => { sent.push(payload as unknown as SyncPayload); }, [], false).flush();
    expect(sent.map((p) => [p.enabled, p.files])).toEqual([[false, []]]);
  });

  it("sends once after a burst of changes, then with a higher seq", async () => {
    const sent: SyncPayload[] = [];
    const s = sync(project(), async (method, payload) => {
      expect(method).toBe("capabilities.sync");
      sent.push(payload as unknown as SyncPayload);
    });
    vi.useFakeTimers();
    s.schedule();
    await vi.advanceTimersByTimeAsync(SYNC_DEBOUNCE_MS - 1);
    s.schedule();
    await vi.advanceTimersByTimeAsync(SYNC_DEBOUNCE_MS - 1);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await s.flush();
    expect(sent.map((p) => [p.seq, p.trusted, p.files.map((f) => f.path)])).toEqual([[1, false, [".cm/mcp.json"]], [2, false, [".cm/mcp.json"]]]);
  });

  it("never has two requests in flight and resends what changed meanwhile", async () => {
    const root = project();
    let inFlight = 0;
    const contents: string[] = [];
    let release!: () => void;
    const first = new Promise<void>((r) => (release = r));
    const s = sync(root, async (_, payload) => {
      expect(++inFlight).toBe(1);
      contents.push((payload as unknown as SyncPayload).files[0]!.content);
      if (contents.length === 1) await first;
      inFlight--;
    });
    const done = s.flush();
    await vi.waitFor(() => expect(contents).toHaveLength(1));
    writeFileSync(join(root, ".cm", "mcp.json"), "{\"changed\":1}");
    void s.flush();
    release();
    await done;
    expect(contents).toEqual(["{}", "{\"changed\":1}"]);
  });

  it("stays quiet without the method or a link, and logs other failures", async () => {
    const log: string[] = [];
    let code: "UnknownMethod" | "TransportUnavailable" | "Internal" = "UnknownMethod";
    const s = sync(project(), () => Promise.reject(new ProtocolError(code, "nope")), log);
    await s.flush();
    code = "TransportUnavailable";
    await s.flush();
    expect(log).toEqual([]);
    code = "Internal";
    await s.flush();
    expect(log).toHaveLength(1);
  });
});

describe("watchSources", () => {
  it("reports only definition paths, including the global directory, and disposes all watchers", () => {
    const watchers: { base: string; glob: string; emit: (p: string) => void; disposed: boolean }[] = [];
    const host: WatchHost = {
      watch(base, glob, emit) {
        const w = { base, glob, emit, disposed: false };
        watchers.push(w);
        return { dispose: () => void (w.disposed = true) };
      },
    };
    const root = join(tmpdir(), "r");
    const global = join(tmpdir(), "g");
    let changes = 0;
    const d = watchSources(host, [root], global, () => changes++);
    const project = watchers.find((w) => w.base === root)!;
    for (const p of [".cm", ".cm/mcp.json", ".agents/rules/a.md"]) project.emit(join(root, ...p.split("/")));
    expect(changes).toBe(3);
    for (const p of [".cm/skills/x/SKILL.md", ".cm/notes.txt", "src/mcp.json"]) project.emit(join(root, ...p.split("/")));
    const top = watchers.find((w) => w.base === global)!;
    for (const p of ["workspaces.json", "runtime", "mcp.json.ab12.tmp"]) top.emit(join(global, p));
    expect(changes).toBe(3);
    top.emit(join(global, "mcp.json"));
    watchers.find((w) => w.base === join(global, "rules"))!.emit(join(global, "rules", "a.md"));
    expect(changes).toBe(5);
    d.dispose();
    expect(watchers.every((w) => w.disposed)).toBe(true);
  });
});
