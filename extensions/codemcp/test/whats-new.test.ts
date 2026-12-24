import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseRelease, RELEASES, type Release } from "../src/releases.js";
import { WhatsNew, type WhatsNewStore } from "../src/ui/whats-new.js";

const dir = join(__dirname, "..", "releases");
const text = { en: "a", vi: "b" };
const release = (version: string): Release => ({ version, highlights: [text], actions: [{ id: "a", type: "note", title: text }] });

const memory = (seed: Record<string, unknown> = {}): WhatsNewStore => {
  const data = new Map(Object.entries(seed));
  return { get: <T>(k: string) => data.get(k) as T | undefined, update: async (k, v) => { data.set(k, v); } };
};
const make = (store: WhatsNewStore, version: string, hadStorage: boolean) => new WhatsNew({ store, version, hadStorage, releases: ["0.4.0", "0.5.0", "0.6.0"].map(release) });
const shown = (w: WhatsNew): string[] => w.view().releases.map((r) => r.version);

describe("release data", () => {
  it("ships every file in releases/, named after its version", () => {
    const files = readdirSync(dir).sort();
    expect(files).toEqual(RELEASES.map((r) => `${r.version}.json`).sort());
    for (const f of files) expect(parseRelease(JSON.parse(readFileSync(join(dir, f), "utf8")) as unknown).version).toBe(f.replace(/\.json$/, ""));
  });

  it("rejects a missing translation, an unknown action type and a bad version", () => {
    const base = release("1.0.0");
    expect(() => parseRelease({ ...base, highlights: [{ en: "a" }] })).toThrow(/vi/);
    expect(() => parseRelease({ ...base, actions: [{ id: "x", type: "runCommand", title: text }] })).toThrow(/unknown action type/);
    expect(() => parseRelease({ ...base, actions: [{ id: "x", type: "openSetting", params: { setting: "editor.fontSize" }, title: text }] })).toThrow(/setting/);
    expect(() => parseRelease({ ...base, version: "1.0" })).toThrow(/version/);
  });
});

describe("what is new after an update", () => {
  it("says nothing on a fresh install, and nothing again afterwards", async () => {
    const store = memory();
    expect(await make(store, "0.5.0", false).start()).toBe(false);
    expect(await make(store, "0.5.0", true).start()).toBe(false);
  });

  it("announces the running release to an upgrade from a version that kept no record", async () => {
    const w = make(memory(), "0.5.0", true);
    expect(await w.start()).toBe(true);
    expect(shown(w)).toEqual(["0.5.0"]);
  });

  it("announces once, with every skipped release, and keeps them after a restart", async () => {
    const store = memory({ "codemcp.whatsNew.lastVersion": "0.4.0" });
    expect(await make(store, "0.6.0", true).start()).toBe(true);
    const second = make(store, "0.6.0", true);
    expect(await second.start()).toBe(false);
    expect(shown(second)).toEqual(["0.6.0", "0.5.0"]);
  });

  it("says nothing on a downgrade", async () => {
    const w = make(memory({ "codemcp.whatsNew.lastVersion": "0.6.0" }), "0.5.0", true);
    expect(await w.start()).toBe(false);
    expect(shown(w)).toEqual(["0.5.0"]);
  });

  it("marks only an action that is on screen", async () => {
    const w = make(memory({ "codemcp.whatsNew.lastVersion": "0.4.0" }), "0.5.0", true);
    await w.start();
    await w.markDone("0.6.0/a");
    await w.markDone("0.5.0/a");
    expect(w.view().done).toEqual(["0.5.0/a"]);
  });
});
