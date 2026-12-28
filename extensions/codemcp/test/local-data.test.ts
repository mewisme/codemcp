import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deleteLocalData, type LocalDataDeps } from "../src/ui/local-data.js";

let root: string;
let state: string;
let storage: string;
let events: string[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cm-local-data-"));
  state = join(root, "CodeMCP", "coordination");
  storage = join(root, "globalStorage", "mewisme.codemcp");
  events = [];
  for (const f of [join(state, "coordinator.db"), join(state, "oauth", "oauth.db"), join(storage, "memory", "a.sqlite"), join(storage, "assets", "bun", "bun.exe"), join(root, "CodeMCP", "other"), join(root, "globalStorage", "another.extension", "data")]) {
    mkdirSync(join(f, ".."), { recursive: true });
    writeFileSync(f, "x");
  }
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function deps(o: Partial<LocalDataDeps> = {}): LocalDataDeps {
  return {
    customStateDir: false,
    stateDir: async () => state,
    storageDir: storage,
    otherWindows: () => 0,
    confirm: async (_title, detail) => { events.push(`confirm ${detail}`); return true; },
    stop: async () => { events.push("stop"); },
    forgetSecrets: async () => { events.push("secrets"); return []; },
    finished: () => { events.push("finished"); },
    refused: () => { events.push("refused"); },
    takeoverMs: 0,
    ...o,
  };
}
const endpoint = (pid: number): void => writeFileSync(join(state, "endpoint.json"), JSON.stringify({ endpoint: "x", token: "t", pid, version: "1.0.0", protocolVersion: 1 }));

describe("Delete Local Data", () => {
  it("names both directories, stops first, then deletes them and nothing beside them", async () => {
    let there = false;
    const outcome = await deleteLocalData(deps({ stop: async () => { events.push("stop"); there = existsSync(join(state, "coordinator.db")); } }));
    expect(outcome).toBe("deleted");
    expect(there).toBe(true); // nothing was deleted while the gateway still ran
    expect(events[0]).toContain(state);
    expect(events[0]).toContain(storage);
    expect(events.slice(1)).toEqual(["stop", "secrets", "finished"]);
    expect(existsSync(state)).toBe(false);
    expect(existsSync(storage)).toBe(false);
    expect(existsSync(join(root, "CodeMCP", "other"))).toBe(true);
    expect(existsSync(join(root, "globalStorage", "another.extension", "data"))).toBe(true);
  });

  it("stops nothing when another window connected while the question was open", async () => {
    let others = 0;
    expect(await deleteLocalData(deps({ otherWindows: () => others, confirm: async () => { others = 1; return true; } }))).toBe("refused");
    expect(events).toEqual(["refused"]);
    expect(existsSync(join(state, "coordinator.db"))).toBe(true);
  });

  it("changes nothing without a yes, while another window is connected, or in a state directory chosen by the user", async () => {
    expect(await deleteLocalData(deps({ confirm: async () => false }))).toBe("cancelled");
    expect(events).toEqual([]);
    expect(await deleteLocalData(deps({ otherWindows: () => 1 }))).toBe("refused");
    expect(await deleteLocalData(deps({ customStateDir: true }))).toBe("refused");
    expect(events).toEqual(["refused", "refused"]);
    expect(existsSync(join(state, "coordinator.db"))).toBe(true);
    expect(existsSync(join(storage, "memory", "a.sqlite"))).toBe(true);
  });

  it("deletes nothing when another window starts a gateway after this one's ended", async () => {
    // Our gateway's endpoint is still there, dead; the other window's appears after the first look.
    const late = deps({ takeoverMs: 5000, stop: async () => { endpoint(1); }, isAlive: (pid) => { if (pid === 4242) return true; endpoint(4242); return false; } });
    expect(await deleteLocalData(late)).toBe("refused");
    expect(existsSync(join(state, "coordinator.db"))).toBe(true);
    expect(existsSync(join(storage, "memory", "a.sqlite"))).toBe(true);
    expect(events).not.toContain("secrets");
    // The endpoint file of a gateway that is gone holds nothing back.
    expect(await deleteLocalData(deps({ isAlive: () => false }))).toBe("deleted");
  });

  it("does not follow a link out of the data, and is content when there is no data", async () => {
    symlinkSync(join(root, "globalStorage", "another.extension"), join(storage, "link"), "junction");
    expect(await deleteLocalData(deps())).toBe("deleted");
    expect(existsSync(join(root, "globalStorage", "another.extension", "data"))).toBe(true);
    expect(await deleteLocalData(deps())).toBe("deleted");
  });
});
