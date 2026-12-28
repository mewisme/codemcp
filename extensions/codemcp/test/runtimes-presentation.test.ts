// The Runtimes & Assets page: a page model from fixture data in every state the host can report, the actions it offers, the
// strict decoding of what the page sends back, and the flow that confirms and validates before the host is asked.
import { describe, expect, it, vi } from "vitest";
import { ACTIONS, ROUTES, type Button } from "../src/ui/presentation/actions.js";
import type { Block, Item, Row } from "../src/ui/presentation/blocks.js";
import { freshView, pageOf, topicsFor, type ViewState } from "../src/ui/presentation/pages.js";
import { shellOf } from "../src/ui/presentation/shell.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { applyUi, knownTarget } from "../src/ui/presentation/targets.js";
import { PresentationStore, type StoreDeps } from "../src/ui/presentation/store.js";
import { resultWords, runtimeAction, type RuntimesFlowDeps } from "../src/ui/runtimes-flow.js";
import type { AssetFact, RuntimesFacts } from "../src/workspace/runtimes-facts.js";
import { NOW, snap, state } from "./support/ui-state.js";

const ACTIVE = { tag: "bun-v1.4.5", version: "1.4.5", size: 99 * 1024 * 1024, installedAt: NOW - 3 * 3600_000 };
const PROVENANCE = { level: "github-digest", signed: false, source: "github.com/oven-sh/bun", tag: "bun-v1.4.5", assetName: "bun-windows-x64.zip", archiveSha256: "ab".repeat(32), stale: false };
const none = { retry: null, reinstall: null, cleanup: null } as const;
/** A Bun fact; a field given as `undefined` is left out, as the host leaves out what it does not know. */
const asset = (over: { [K in keyof AssetFact]?: AssetFact[K] | undefined } = {}): AssetFact => {
  const merged: Record<string, unknown> = { id: "bun", state: "ready", channel: "latest", target: "windows-x64", active: ACTIVE, installedCount: 1, provenance: PROVENANCE, can: { ...none, retry: "alreadyReady" }, ...over };
  for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
  return merged as unknown as AssetFact;
};
const facts = (over: Partial<RuntimesFacts> = {}): RuntimesFacts => ({
  platform: "win32-x64", remote: null, trusted: true, activation: true,
  settings: { autoDownload: true, updateCheckIntervalHours: 24, bun: { enabled: true, channel: "latest", tag: "" }, python: { enabled: true, customInterpreter: false }, problems: [] },
  assets: [asset()],
  runtimes: [{ runtime: "python", state: "ready", version: "3.12.4", source: "project", venv: true }, { runtime: "bun", state: "ready", version: "1.4.5" }],
  kernels: [], pending: [], ...over,
});
const page = (runtimes?: RuntimesFacts, extra: Parameters<typeof state>[0] = {}, runtimeTab: ViewState["runtimeTab"] = "assets"): Block[] => pageOf("runtimes", state({ ...(runtimes ? { runtimes } : {}), ...extra }), { ...freshView(), runtimeTab }).blocks;
/** The first tab: what can run now, and every page-wide notice. */
const main = (runtimes: RuntimesFacts): Block[] => page(runtimes, {}, "runtimes");
const rows = (bs: Block[]): Row[] => flat(bs).flatMap((b) => (b.t === "rows" ? b.items : []));

const flat = (bs: Block[]): Block[] => bs.flatMap((b) => (b.t === "disclosure" ? [b, ...flat(b.blocks)] : [b]));
const text = (bs: Block[]): string => JSON.stringify(bs);
const banners = (bs: Block[]) => flat(bs).flatMap((b) => (b.t === "banner" ? [b] : []));
const buttons = (bs: Block[]): Button[] => flat(bs).flatMap((b) => (b.t === "buttons" ? [...b.items, ...(b.menu ?? [])] : b.t === "banner" ? (b.actions ?? []) : b.t === "list" ? b.items.flatMap((i) => [...(i.actions ?? []), ...(i.menu ?? [])]) : []));
const list = (bs: Block[], label: string): Item[] => { const l = flat(bs).find((b) => b.t === "list" && b.label === label); return l && l.t === "list" ? l.items : []; };
/** The facts of one section (the blocks after the level-2 heading `of`, up to the next level-2 heading); Bun's by default. */
const facts_ = (bs: Block[], of = "JavaScript and TypeScript (Bun)"): Record<string, string> => {
  const from = bs.findIndex((b) => b.t === "heading" && b.level === 2 && b.text === of);
  const rest = from < 0 ? bs : bs.slice(from + 1);
  const end = rest.findIndex((b) => b.t === "heading" && b.level === 2);
  return Object.fromEntries(flat(end < 0 ? rest : rest.slice(0, end)).flatMap((b) => (b.t === "facts" ? b.items.map((i) => [i.k, i.v]) : [])));
};
const button = (bs: Block[], label: string): Button => buttons(bs).find((b) => b.label === label)!;

describe("the page is a route of the existing Center", () => {
  it("is listed, titled, fetches only its own topic and has the same shell as every page", () => {
    expect(ROUTES).toContain("runtimes");
    expect(pageOf("runtimes", state(), freshView()).title).toBe("Runtimes & Assets");
    expect(topicsFor("runtimes")).toEqual(["runtimes"]);
    for (const route of ROUTES) if (route !== "runtimes" && route !== "overview") expect(topicsFor(route)).not.toContain("runtimes");
    expect(shellOf(state(), "runtimes").nav.flatMap((g) => g.items).filter((n) => n.active).map((n) => n.route)).toEqual(["runtimes"]);
  });
});

describe("every state the host can report", () => {
  it("no host: says so, shows no stale facts, offers no action", () => {
    const bs = page();
    expect(banners(bs)[0]).toMatchObject({ tone: "warn", title: "The workspace host is not connected" });
    expect(buttons(bs)).toEqual([]);
    expect(text(bs)).not.toContain("Ready");
  });

  it("a host that failed to answer shows why instead of an empty page", () => {
    const bs = pageOf("runtimes", state({ runtimesError: "the workspace host did not answer in time" }), freshView()).blocks;
    expect(banners(bs)[0]).toMatchObject({ title: "The runtimes could not be read", text: "the workspace host did not answer in time" });
  });

  it("ready: Bun's installed tag, size, verification label exactly as recorded, and the last known good", () => {
    const bs = page(facts({ assets: [asset({ can: { ...none, retry: "alreadyReady" }, lastCheckedAt: NOW - 60_000 })] }));
    expect(banners(bs)).toEqual([]);
    expect(facts_(bs)).toMatchObject({
      Status: "Ready", Channel: "Latest release", "Installed version": "1.4.5 (release bun-v1.4.5)", Size: "99 MB",
      "Publisher signature": expect.stringContaining("Not signed"),
      Source: "github.com/oven-sh/bun", "Release asset": "bun-windows-x64.zip in bun-v1.4.5", "SHA-256 of the archive": "ab".repeat(32),
      Verification: expect.stringContaining("github-digest"),
    });
    expect(button(bs, "Retry").disabledReason).toContain("installed and ready");
    expect(button(bs, "Retry").target).toBe("bun");
    expect(button(bs, "Clean up").danger).toBe(true);
    const group = bs.find((b) => b.t === "buttons");
    expect(group).toMatchObject({ t: "buttons", layout: "equal" });
    if (group?.t === "buttons") { expect(group.items).toHaveLength(2); expect(group.menu?.map((b) => b.label)).toEqual(["Clean up"]); }
  });

  it("a pinned channel shows the pinned tag; the stand-in earlier install is labelled when the network could not be used", () => {
    const bs = page(facts({ settings: { ...facts().settings, bun: { enabled: true, channel: "pinned", tag: "bun-v1.2.3" } }, assets: [asset({ channel: "pinned", offline: true, provenance: { ...PROVENANCE, stale: true } })] }));
    expect(facts_(bs)["Channel"]).toBe("Pinned version: bun-v1.2.3");
    expect(facts_(bs)["Standing in"]).toContain("network could not be used");
    expect(facts_(bs)["Status"]).toBe("Ready (offline)");
  });

  it("not installed", () => {
    const f = facts({ assets: [asset({ state: "missing", active: undefined, provenance: undefined, installedCount: 0, can: { retry: null, reinstall: null, cleanup: null } })], runtimes: [{ runtime: "python", state: "ready", version: "3.12.4", source: "system" }, { runtime: "bun", state: "unavailable", reason: "the JavaScript runtime is not installed and could not be downloaded (offline?)", retryable: true }] });
    const bs = page(f);
    expect(facts_(bs)).toMatchObject({ Status: "Not installed", "Installed version": "None" });
    expect(banners(main(f))[0]!.title).toBe("Python is ready; JavaScript and TypeScript are not");
    expect(text(main(f))).toContain("JavaScript and TypeScript (Bun) cannot run: the JavaScript runtime is not installed");
    expect(button(bs, "Retry")).toMatchObject({ primary: true });
  });

  it("provisioning: the phase, progress and speed are shown while downloading and the buttons wait", () => {
    const bs = page(facts({ assets: [asset({ state: "downloading", active: undefined, provenance: undefined, installedCount: 0, progress: { phase: "downloading", receivedBytes: 22 * 1024 * 1024, totalBytes: 88 * 1024 * 1024, bytesPerSecond: 3 * 1024 * 1024 }, can: { retry: "busy", reinstall: "busy", cleanup: "busy" } })], runtimes: [{ runtime: "python", state: "ready", version: "3.12.4" }, { runtime: "bun", state: "provisioning", reason: "the JavaScript runtime is being installed" }], pending: [{ id: "bun", summary: "Installing bun", state: "running", startedAt: NOW - 30_000, progress: { phase: "downloading", receivedBytes: 22 * 1024 * 1024, totalBytes: 88 * 1024 * 1024 } }] }));
    expect(facts_(bs)).toMatchObject({ Status: "Downloading", Download: "22 MB of 88 MB (25%) · 3.0 MB/s" });
    for (const label of ["Retry", "Reinstall", "Clean up"]) expect(button(bs, label).disabledReason, label).toContain("install is already running");
    const pending = list(bs, "Downloads in progress");
    expect(pending).toHaveLength(1);
    expect(pending[0]!.progress).toEqual({ value: 25, text: "22 MB of 88 MB (25%)" });
    expect(pending[0]!.actions).toEqual([{ label: "Cancel download", icon: "close", action: "runtimes.cancelInstall", target: "bun" }]);
  });

  it("failed: the error is shown with its code and Retry is the main action", () => {
    const bs = page(facts({ assets: [asset({ state: "failed", active: undefined, provenance: undefined, installedCount: 0, error: { code: "digest_mismatch", message: "the download did not match the checksum GitHub publishes" }, can: { retry: null, reinstall: null, cleanup: null } })] }));
    expect(banners(bs).find((b) => b.tone === "error")).toMatchObject({ title: "The install failed", text: "the download did not match the checksum GitHub publishes (code: digest_mismatch)" });
    expect(button(bs, "Retry").primary).toBe(true);
  });

  it("offline: a warning that says whether anything keeps working", () => {
    const withBun = page(facts({ assets: [asset({ offline: true, error: { code: "network", message: "x" } })] }));
    expect(banners(withBun).find((b) => b.title.startsWith("Offline"))!.text).toContain("installed version keeps working");
    const without = page(facts({ assets: [asset({ state: "failed", active: undefined, provenance: undefined, error: { code: "network", message: "x" } })] }));
    expect(banners(without).find((b) => b.title.startsWith("Offline"))!.text).toContain("Nothing is installed yet");
  });

  it("rate-limited: says GitHub's limit and when to try again, from the time the manager gave", () => {
    const bs = page(facts({ assets: [asset({ state: "failed", error: { code: "rate_limited", message: "x", retryAtMs: NOW + 10 * 60_000 } })] }));
    expect(banners(bs).find((b) => b.title === "GitHub's rate limit was reached")!.text).toContain("10m 0s");
  });

  it("unsupported platform: nothing is offered and the reason is the manager's", () => {
    const f = facts({ platform: "freebsd-x64", assets: [asset({ state: "unsupported", active: undefined, provenance: undefined, installedCount: 0, unsupportedReason: "Bun has no build for freebsd-x64", can: { retry: "unsupported", reinstall: "unsupported", cleanup: "unsupported" } })], runtimes: [{ runtime: "python", state: "ready", version: "3.12.4" }, { runtime: "bun", state: "unsupported", reason: "this platform has no Bun build" }] });
    const bs = page(f);
    expect(banners(bs).find((b) => b.title === "Bun is not available on this platform")!.text).toBe("Bun has no build for freebsd-x64");
    expect(["Retry", "Reinstall", "Clean up"].every((l) => button(bs, l).disabledReason === "There is no build of it for this platform.")).toBe(true);
    expect(text(main(f))).toContain("this platform is not supported");
    expect(text(bs)).toContain("freebsd-x64");
  });

  it("Bun turned off in settings", () => {
    const on = facts();
    const bs = page({ ...on, settings: { ...on.settings, bun: { ...on.settings.bun, enabled: false } }, assets: [asset({ can: { retry: "turnedOff", reinstall: "turnedOff", cleanup: null } })], runtimes: [on.runtimes[0]!, { runtime: "bun", state: "disabled", reason: "turned off in the codemcp.eval.bun.enabled setting" }] });
    expect(facts_(bs)["Status"]).toBe("Turned off in settings");
    expect(button(bs, "Reinstall").disabledReason).toContain("turned off in settings");
  });

  it("Python: version and where it came from, never a path; unavailable says what can be done", () => {
    const ok = page(facts());
    expect(facts_(ok, "Python")).toMatchObject({ Version: "3.12.4", "Found in": "the project's virtual environment", "Interpreter setting": "Empty: found automatically" });
    const goneFacts = facts({ runtimes: [{ runtime: "python", state: "unavailable", reason: "no Python 3.9 or newer was found", retryable: true }, { runtime: "bun", state: "ready", version: "1.4.5" }], settings: { ...facts().settings, python: { enabled: true, customInterpreter: true } } });
    const gone = page(goneFacts);
    expect(banners(gone).find((b) => b.title === "Python is not available")!.text).toBe("no Python 3.9 or newer was found. Install Python 3 or choose an interpreter in settings. With neither, CodeMCP downloads its own when automatic downloads are on.");
    expect(facts_(gone, "Python")["Interpreter setting"]).toContain("only candidate");
    expect(text(main(goneFacts))).toContain("Python cannot run: no Python 3.9 or newer was found.");
  });

  it("an untrusted workspace is stated as a reason; a host with no active workspace is not a problem and says nothing", () => {
    const bs = main(facts({ trusted: false, activation: false }));
    expect(text(bs)).toContain("This workspace is not trusted");
    expect(text(bs)).not.toContain("No workspace is active on this host");
    expect(list(page(facts({ trusted: false, activation: false }), {}, "kernels"), "Active execute kernels")).toEqual([]);
  });

  it("settings that were ignored are listed in words", () => {
    const bs = main(facts({ settings: { ...facts().settings, problems: ["codemcp.assets.updateCheckIntervalHours must be a whole number from 1 to 720; 24 is used"] } }));
    expect(banners(bs).find((b) => b.title === "Some settings were ignored")!.text).toContain("updateCheckIntervalHours");
  });

  it("the grammar summary comes from the host's grammar status", () => {
    const bs = page(facts({ grammars: { release: "r1", total: 40, linked: 10, installed: 3, notInstalled: 27, invalid: 1, downloadsAllowed: false } }));
    expect(facts_(bs, "Syntax grammars")).toMatchObject({ Languages: "40", "Built in": "10", "Downloaded and verified": "3", "Not installed": "27", Damaged: "1", Downloads: "Off (setting codemcp.ast.downloadGrammars)" });
  });
});

describe("the Runtimes tab", () => {
  const tab = (f: RuntimesFacts) => page(f, {}, "runtimes");

  it("shows Bun and Python first as one row each, then the other assets, with provenance folded away", () => {
    const bs = tab(facts({ assets: [asset(), asset({ id: "camoufox", active: { ...ACTIVE, version: "159.0" } })], grammars: { release: "r1", total: 42, linked: 42, installed: 0, notInstalled: 0, invalid: 0, downloadsAllowed: true } }));
    expect(rows(bs).map((r) => [r.title, r.status?.label])).toEqual([["Bun 1.4.5", "Ready"], ["Python 3.12.4", "Ready"], ["Syntax grammars", "Installed"], ["Camoufox", "Ready"]]);
    expect(rows(bs)[0]!.go).toMatchObject({ action: "ui.runtimes.tab", target: "assets" });
    const source = bs.find((b) => b.t === "disclosure" && b.summary === "Source and verification");
    expect(text(source ? [source] : [])).toContain("Not signed");
    expect(text(source ? [source] : [])).toContain("github-digest");
  });

  it("a download is a card with the measured bar, speed and Cancel", () => {
    const bs = tab(facts({ assets: [asset({ state: "downloading", active: undefined, provenance: undefined, progress: { phase: "downloading", receivedBytes: 22 * 1024 * 1024, totalBytes: 88 * 1024 * 1024, bytesPerSecond: 3 * 1024 * 1024 } })], pending: [{ id: "bun", summary: "Installing bun", state: "running", startedAt: NOW - 30_000 }] }));
    const card = bs.find((b): b is Extract<Block, { t: "card" }> => b.t === "card")!;
    expect(card).toMatchObject({ title: "Bun", status: { label: "Downloading" }, buttons: [{ action: "runtimes.cancelInstall", target: "bun" }] });
    expect(card.body).toEqual([expect.objectContaining({ t: "progress", value: 25, aside: "25%", text: "22 MB of 88 MB (25%) · 3.0 MB/s" })]);
  });

  it("a failed install offers Retry as the one primary action", () => {
    const bs = tab(facts({ assets: [asset({ state: "failed", active: undefined, provenance: undefined, error: { code: "digest_mismatch", message: "bad checksum" } })], runtimes: [{ runtime: "python", state: "ready", version: "3.12.4" }, { runtime: "bun", state: "unavailable", reason: "not installed" }] }));
    const card = bs.find((b): b is Extract<Block, { t: "card" }> => b.t === "card")!;
    expect(card).toMatchObject({ tone: "error", buttons: [{ action: "runtimes.retry", target: "bun", primary: true }] });
    expect(card.text).toContain("digest_mismatch");
  });

  it("without a host the two runtimes are Unknown and the download settings stay reachable", () => {
    const p = pageOf("runtimes", state(), freshView());
    expect(rows(p.blocks).map((r) => r.status?.label)).toEqual(["Unknown", "Unknown"]);
    expect(p.head?.buttons).toEqual([expect.objectContaining({ action: "ui.runtimes.tab", target: "settings" })]);
  });
});

describe("kernels: owner-safe metadata with Stop and Reset", () => {
  const k = { kernelId: "ek-0123456789abcdef", runtime: "python" as const, state: "running", persistent: true, ageMs: 5 * 60_000, idleMs: 0, cellRunning: true, queued: 1 };
  it("shows runtime, age and whether a cell runs; Stop and Reset name only the kernel id", () => {
    const bs = page(facts({ kernels: [k, { ...k, kernelId: "ek-aaaaaaaaaaaaaaaa", runtime: "bun", state: "ready", cellRunning: false, idleMs: 3 * 60_000, persistent: false, queued: 0 }] }), {}, "kernels");
    const rows = list(bs, "Active execute kernels");
    expect(rows.map((r) => [r.title, r.status?.label])).toEqual([["Python kernel", "A cell is running"], ["JavaScript and TypeScript (Bun) kernel", "Idle"]]);
    expect(rows[0]!.subtitle).toBe("age 5m · 1 cell(s) waiting");
    expect(rows[1]!.subtitle).toContain("single use");
    const stop = { label: "Stop", icon: "stop-circle", action: "runtimes.stopKernel", danger: true };
    const reset = { label: "Reset", icon: "discard", action: "runtimes.resetKernel" };
    // A running cell keeps Stop in reach; an idle kernel keeps Reset and folds Stop away.
    expect(rows[0]!.actions).toEqual([{ ...stop, target: "ek-0123456789abcdef" }]);
    expect(rows[0]!.menu).toEqual([{ ...reset, target: "ek-0123456789abcdef" }]);
    expect(rows[1]!.actions).toEqual([{ ...reset, iconOnly: true, target: "ek-aaaaaaaaaaaaaaaa" }]);
    expect(rows[1]!.menu).toEqual([{ ...stop, target: "ek-aaaaaaaaaaaaaaaa" }]);
    expect(text(bs)).not.toMatch(/"sessionId"|"cwd"|"principal"/);
  });
});

describe("what the page never shows", () => {
  it("no path, URL with a query, token or absolute location in any state", () => {
    const states = [facts(), facts({ assets: [asset({ state: "failed", error: { code: "storage", message: "could not write <path>" } })] }), facts({ kernels: [{ kernelId: "ek-0123456789abcdef", runtime: "python", state: "ready", persistent: true, ageMs: 1, idleMs: 1, cellRunning: false, queued: 0 }] })];
    for (const f of states) for (const tab of ["runtimes", "kernels", "assets"] as const) expect(text(page(f, {}, tab))).not.toMatch(/[A-Za-z]:\\|\/Users\/|\/home\/|https?:\/\/|\?token|Bearer/);
  });

  it("does not describe capabilities that do not exist yet", () => {
    const all = text(page(facts()));
    for (const word of ["bridge", "workpool", "completion(", "agent("]) expect(all).not.toContain(word);
  });

});

describe("the actions the page offers are allowlisted, validated, and never carry a path", () => {
  it("each button is a registered action with a valid target kind", () => {
    const f = facts({ kernels: [{ kernelId: "ek-0123456789abcdef", runtime: "bun", state: "ready", persistent: true, ageMs: 1, idleMs: 1, cellRunning: false, queued: 0 }], pending: [{ id: "bun", summary: "s", state: "running", startedAt: NOW }] });
    const bs = [...page(f), ...page(f, {}, "kernels")];
    const runtimeButtons = buttons(bs).filter((b) => b.action?.startsWith("runtimes."));
    expect(runtimeButtons.map((b) => b.action).sort()).toEqual(["runtimes.cancelInstall", "runtimes.cleanup", "runtimes.reinstall", "runtimes.resetKernel", "runtimes.retry", "runtimes.stopKernel"].sort());
    for (const b of runtimeButtons) expect(ACTIONS[b.action!]).toMatchObject({ kind: "command", target: expect.stringMatching(/^(asset|kernel)$/) });
  });

  it("decodes only an action with a target and refuses a forged or malformed one", () => {
    expect(decodeWebviewMessage({ type: "action", action: "runtimes.reinstall", target: "bun" })).toEqual({ type: "action", action: "runtimes.reinstall", target: "bun" });
    expect(decodeWebviewMessage({ type: "action", action: "runtimes.reinstall" })).toBeUndefined();
    for (const target of ["../bun", "bun;calc", "C:\\x", "a".repeat(81), "", 7, null, { id: "bun" }]) expect(decodeWebviewMessage({ type: "action", action: "runtimes.reinstall", target }), String(target)).toBeUndefined();
    expect(decodeWebviewMessage({ type: "action", action: "runtimes.install", target: "bun" })).toBeUndefined();
    expect(decodeWebviewMessage({ type: "action", action: "runtimes.reinstall", target: "bun", path: "C:\\x" })).toBeUndefined();
    expect(decodeWebviewMessage({ type: "navigate", route: "runtimes" })).toEqual({ type: "navigate", route: "runtimes" });
  });

  it("a target must still exist in the live facts: stale, forged and unlisted ids are unknown", () => {
    const st = state({ runtimes: facts({ kernels: [{ kernelId: "ek-0123456789abcdef", runtime: "bun", state: "ready", persistent: true, ageMs: 1, idleMs: 1, cellRunning: false, queued: 0 }] }) });
    expect(knownTarget("asset", "codemcp.runtimes.retry", "bun", st)).toBe(true);
    expect(knownTarget("asset", "codemcp.runtimes.retry", "python", st)).toBe(false);
    expect(knownTarget("kernel", "codemcp.runtimes.stopKernel", "ek-0123456789abcdef", st)).toBe(true);
    expect(knownTarget("kernel", "codemcp.runtimes.stopKernel", "ek-ffffffffffffffff", st)).toBe(false);
    expect(knownTarget("kernel", "codemcp.runtimes.stopKernel", "bun", st)).toBe(false);
    const gone = state();
    expect(knownTarget("asset", "codemcp.runtimes.retry", "bun", gone)).toBe(false);
    expect(knownTarget("kernel", "codemcp.runtimes.stopKernel", "ek-0123456789abcdef", gone)).toBe(false);
    expect(applyUi("subagent-run", "bun", st, freshView())).toBeUndefined();
  });
});

describe("the store fetches the facts from the workspace host only", () => {
  const deps = (host: StoreDeps["host"], attached = true): StoreDeps => ({
    snapshot: () => (attached ? snap() : snap({ companion: { state: "unavailable", reason: "x" } as never })),
    gateway: () => Promise.resolve({}), host, identity: () => (attached ? "ws1:x" : undefined), approvals: () => ({ pending: [], history: [] }),
    features: () => state().features, now: () => NOW, setTimeout: () => 0, clearTimeout: () => undefined, log: () => undefined,
  });
  it("keeps the answer, drops it with a typed error when the host fails, and asks nothing without a window identity", async () => {
    const calls: string[] = [];
    const s = new PresentationStore(deps((m) => { calls.push(m); return Promise.resolve({ ...facts() } as unknown as Record<string, unknown>); }));
    await s.fetch(["runtimes"]);
    expect(calls).toEqual(["inspect.runtimes"]);
    expect(s.state().runtimes?.platform).toBe("win32-x64");
    const failing = new PresentationStore(deps(() => Promise.reject(new Error("the workspace host did not answer"))));
    await failing.fetch(["runtimes"]);
    expect(failing.state().runtimes).toBeUndefined();
    expect(failing.state().runtimesError).toContain("did not answer");
    const calls2: string[] = [];
    const detached = new PresentationStore(deps((m) => { calls2.push(m); return Promise.resolve({}); }, false));
    await detached.fetch(["runtimes"]);
    expect(calls2).toEqual([]);
    expect(detached.state().runtimes).toBeUndefined();
  });

  it("an age ticking on is not a change worth a redraw; a progress step is", async () => {
    let f = facts({ kernels: [{ kernelId: "ek-0123456789abcdef", runtime: "bun", state: "ready", persistent: true, ageMs: 1000, idleMs: 1000, cellRunning: false, queued: 0 }] });
    const s = new PresentationStore(deps(() => Promise.resolve({ ...f } as unknown as Record<string, unknown>)));
    const changes: string[] = [];
    s.onDidChange((c) => changes.push([...c].join()));
    await s.fetch(["runtimes"]);
    f = { ...f, kernels: [{ ...f.kernels[0]!, ageMs: 4000, idleMs: 4000 }] };
    await s.fetch(["runtimes"]);
    expect(changes).toEqual(["runtimes"]);
    f = { ...f, assets: [asset({ state: "downloading", progress: { phase: "downloading", receivedBytes: 5 } })] };
    await s.fetch(["runtimes"]);
    expect(changes).toEqual(["runtimes", "runtimes"]);
  });
});

describe("the flow behind each button", () => {
  const rig = (f: RuntimesFacts | undefined, answer = true, hostReply: Record<string, unknown> = { ok: true, code: "started" }) => {
    const infos: string[] = [];
    const warns: string[] = [];
    const asked: string[] = [];
    const host = vi.fn<RuntimesFlowDeps["host"]>(() => Promise.resolve(hostReply));
    const d: RuntimesFlowDeps = { host, ui: { confirm: (m, _d, b) => { asked.push(`${m}|${b}`); return Promise.resolve(answer); }, info: (m) => infos.push(m), warn: (m) => warns.push(m) }, facts: () => f, refresh: () => Promise.resolve() };
    return { d, host, infos, warns, asked };
  };

  it("asks first for what discards something, and does nothing when the answer is no", async () => {
    for (const [action, button] of [["reinstall", "Reinstall"], ["cleanup", "Clean up"]] as const) {
      const t = rig(facts({ assets: [asset({ can: none })] }), false);
      expect(await runtimeAction(t.d, action, "bun"), action).toBe("cancelled");
      expect(t.asked[0]).toMatch(new RegExp(`\\|${button}$`));
      expect(t.host).not.toHaveBeenCalled();
    }
  });

  it("Retry and Cancel download do not ask; the host gets exactly the action and the target", async () => {
    const t = rig(facts({ assets: [asset({ state: "failed", can: none })], pending: [{ id: "bun", summary: "s", state: "running", startedAt: 0 }] }));
    expect(await runtimeAction(t.d, "retry", "bun")).toBe("done");
    expect(t.host).toHaveBeenLastCalledWith("runtimes.act", { action: "retry", target: "bun" });
    expect(t.asked).toEqual([]);
    expect(t.infos[0]).toContain("download started");
    expect(await runtimeAction(t.d, "cancelInstall", "bun")).toBe("done");
    expect(t.host).toHaveBeenLastCalledWith("runtimes.act", { action: "cancelInstall", target: "bun" });
  });

  it("refuses by the page's own facts before asking the host, with the reason in words", async () => {
    const t = rig(facts({ assets: [asset({ can: { ...none, reinstall: "installedChannel" } })] }));
    expect(await runtimeAction(t.d, "reinstall", "bun")).toBe("refused");
    expect(t.host).not.toHaveBeenCalled();
    expect(t.warns[0]).toContain("Installed only channel never downloads");
    expect(await runtimeAction(rig(facts()).d, "cancelInstall", "bun")).toBe("refused");
    expect(await runtimeAction(rig(facts()).d, "stopKernel", "ek-0123456789abcdef")).toBe("refused");
    expect(await runtimeAction(rig(facts()).d, "retry", "node")).toBe("refused");
  });

  it("says so when the host is not connected and changes nothing", async () => {
    const t = rig(undefined);
    expect(await runtimeAction(t.d, "retry", "bun")).toBe("refused");
    expect(t.host).not.toHaveBeenCalled();
    expect(t.warns[0]).toContain("has not answered");
  });

  it("stopping or resetting a kernel asks, naming what is lost, then reports only what the host confirmed", async () => {
    const f = facts({ kernels: [{ kernelId: "ek-0123456789abcdef", runtime: "python", state: "running", persistent: true, ageMs: 1, idleMs: 1, cellRunning: true, queued: 0 }] });
    const t = rig(f, true, { ok: true, code: "kernelStopped" });
    expect(await runtimeAction(t.d, "stopKernel", "ek-0123456789abcdef")).toBe("done");
    expect(t.asked[0]).toBe("Stop this python kernel?|Stop kernel");
    expect(t.infos[0]).toBe("The kernel and its processes are gone.");
    const unconfirmed = rig(f, true, { ok: false, code: "kernelUnconfirmed" });
    expect(await runtimeAction(unconfirmed.d, "stopKernel", "ek-0123456789abcdef")).toBe("refused");
    expect(unconfirmed.warns[0]).toContain("could not be confirmed");
    expect(unconfirmed.infos).toEqual([]);
    const no = rig(f, false);
    expect(await runtimeAction(no.d, "resetKernel", "ek-0123456789abcdef")).toBe("cancelled");
    expect(no.host).not.toHaveBeenCalled();
  });

  it("an answer the editor cannot read is not reported as success", async () => {
    const t = rig(facts({ assets: [asset({ can: none })] }), true, { nonsense: 1 });
    expect(await runtimeAction(t.d, "cleanup", "bun")).toBe("refused");
    expect(t.infos).toEqual([]);
  });

  it("every result code has words, and counts come from the host's numbers", () => {
    expect(resultWords({ ok: true, code: "cleaned", removed: 2, freedMB: 150, kept: 0 }, "Bun")).toBe("Bun: removed 2 older version(s) and freed 150 MB.");
    expect(resultWords({ ok: true, code: "cleaned", removed: 0 }, "Bun")).toContain("nothing to remove");
  });
});

describe("the Camoufox row", () => {
  const CAM = "Browser (Camoufox)";
  const camActive = { tag: "v152.0.4-beta.30", version: "152.0.4-beta.30", size: 981_226_456, installedAt: NOW - 3600_000 };
  const cam = (over: { [K in keyof AssetFact]?: AssetFact[K] | undefined } = {}): AssetFact =>
    asset({ id: "camoufox", channel: "pinned", target: "win-x64", active: camActive, provenance: { ...PROVENANCE, source: "github.com/mewisme/camoufox-mirror", tag: camActive.tag, assetName: "camoufox-152.0.4-beta.30-win.x86_64.zip" }, ...over });
  const withCam = (c: AssetFact, extra: Partial<RuntimesFacts> = {}): Block[] => page(facts({ assets: [asset(), c], ...extra }));

  it("shows its own section after Bun's, with the real installed size and the pinned release", () => {
    const bs = withCam(cam());
    const headings = bs.flatMap((b) => (b.t === "heading" && b.level === 2 ? [b.text] : []));
    expect(headings.indexOf("JavaScript and TypeScript (Bun)")).toBeLessThan(headings.indexOf(CAM));
    expect(facts_(bs, CAM)).toMatchObject({ Status: "Ready", Channel: "Pinned version: v152.0.4-beta.30", "Installed version": "152.0.4-beta.30 (release v152.0.4-beta.30)", Size: "936 MB", "Build for this machine": "win-x64" });
    expect(text(bs)).toContain("github.com/mewisme/camoufox-mirror");
    expect(Object.keys(facts_(bs, CAM))).not.toContain("Reported by the runtime");
  });

  it("its buttons name Camoufox as the target and use the same commands as Bun's", () => {
    const bs = withCam(cam());
    const mine = flat(bs).filter((b) => b.t === "buttons" && b.label === "Camoufox actions");
    expect(mine).toHaveLength(1);
    const group = mine[0] as Extract<Block, { t: "buttons" }>;
    const items = [...group.items, ...(group.menu ?? [])];
    expect(items.map((i) => [i.label, i.action, i.target])).toEqual([["Retry", "runtimes.retry", "camoufox"], ["Reinstall", "runtimes.reinstall", "camoufox"], ["Clean up", "runtimes.cleanup", "camoufox"]]);
    expect(items.find((i) => i.label === "Retry")?.disabledReason).toMatch(/installed and ready/);
  });

  it("not installed: says how large it is before anything is downloaded", () => {
    const bs = withCam(cam({ state: "missing", active: undefined, provenance: undefined, installedCount: 0, can: { retry: null, reinstall: null, cleanup: null } }));
    expect(banners(bs).find((b) => b.title === "A large download")?.text).toMatch(/1\.3 GB.*2\.6 GB.*never inside a project/);
    expect(facts_(bs, CAM)).toMatchObject({ Status: "Not installed", "Installed version": "None" });
    expect(button(bs, "Retry")).toBeDefined();
  });

  it("automatic downloads off: says so and still offers an install on demand", () => {
    const bs = withCam(cam({ state: "disabled", active: undefined, provenance: undefined, installedCount: 0, can: { retry: null, reinstall: null, cleanup: null } }));
    expect(facts_(bs, CAM).Status).toBe("Automatic downloads are off");
    const retry = (flat(bs).find((b) => b.t === "buttons" && b.label === "Camoufox actions") as Extract<Block, { t: "buttons" }>).items.find((i) => i.label === "Retry")!;
    expect(retry.disabledReason).toBeUndefined();
  });

  it("unsupported: names Camoufox, gives the manager's reason, shows no large-download notice and no working button", () => {
    const bs = withCam(cam({ state: "unsupported", active: undefined, provenance: undefined, installedCount: 0, target: undefined, unsupportedReason: "camoufox has no build for this system (linux x64 musl)", can: { retry: "unsupported", reinstall: "unsupported", cleanup: "unsupported" } }));
    const un = banners(bs).find((b) => b.title === "Camoufox is not available on this platform");
    expect(un?.text).toContain("linux x64 musl");
    expect(banners(bs).some((b) => b.title === "A large download")).toBe(false);
    const items = (flat(bs).find((b) => b.t === "buttons" && b.label === "Camoufox actions") as Extract<Block, { t: "buttons" }>).items;
    expect(items.every((i) => i.disabledReason !== undefined)).toBe(true);
  });

  it("offline with nothing installed: says the browser tools cannot run until a download succeeds", () => {
    const bs = withCam(cam({ state: "failed", offline: true, active: undefined, provenance: undefined, installedCount: 0, error: { code: "network", message: "the network request failed" }, can: { retry: null, reinstall: null, cleanup: null } }));
    expect(banners(bs).find((b) => b.title === "Offline or GitHub could not be reached")?.text).toBe("Nothing is installed yet, so the browser tools cannot run until a download succeeds.");
  });

  it("a failed install says why and keeps the integrity code visible", () => {
    const bs = withCam(cam({ state: "failed", error: { code: "digest_mismatch", message: "the downloaded file does not match the SHA-256 GitHub published for it" } }));
    expect(banners(bs).find((b) => b.title === "The install failed")?.text).toContain("digest_mismatch");
  });

  it("a failed update of a working install warns with the reason and does not call the install failed", () => {
    const bs = withCam(cam({ state: "ready", error: { code: "smoke_failed", message: "the installed program failed its health check" }, can: { retry: null, reinstall: null, cleanup: null } }));
    expect(banners(bs).find((b) => b.title === "The update did not finish")).toMatchObject({ tone: "warn", text: "The installed version keeps working. the installed program failed its health check (code: smoke_failed)" });
    expect(banners(bs).some((b) => b.title === "The install failed")).toBe(false);
    expect(facts_(bs, CAM)).toMatchObject({ Status: "Ready" });
  });

  it("the download and the unpacking each show measured progress, in the row and in the running list", () => {
    const down = withCam(cam({ state: "downloading", progress: { phase: "downloading", receivedBytes: 200 * 1024 * 1024, totalBytes: 493 * 1024 * 1024, bytesPerSecond: 40 * 1024 * 1024 }, can: { retry: "busy", reinstall: "busy", cleanup: "busy" } }), { pending: [{ id: "camoufox", summary: "Installing camoufox", state: "running", startedAt: NOW - 5000, progress: { phase: "downloading", receivedBytes: 200 * 1024 * 1024, totalBytes: 493 * 1024 * 1024, bytesPerSecond: 40 * 1024 * 1024 } }] });
    expect(facts_(down, CAM)).toMatchObject({ Status: "Downloading", Download: "200 MB of 493 MB (40%) · 40 MB/s" });
    const it1 = list(down, "Downloads in progress")[0]!;
    expect(it1).toMatchObject({ title: "Camoufox download", progress: { value: 40 } });
    expect(it1.actions).toEqual([{ label: "Cancel download", icon: "close", action: "runtimes.cancelInstall", target: "camoufox" }]);
    const unpack = withCam(cam({ state: "extracting", progress: { phase: "extracting", receivedBytes: 500 * 1024 * 1024, totalBytes: 1000 * 1024 * 1024 }, can: { retry: "busy", reinstall: "busy", cleanup: "busy" } }), { pending: [{ id: "camoufox", summary: "Installing camoufox", state: "running", startedAt: NOW - 5000, progress: { phase: "extracting", receivedBytes: 500 * 1024 * 1024, totalBytes: 1000 * 1024 * 1024 } }] });
    expect(facts_(unpack, CAM)).toMatchObject({ Status: "Unpacking", Unpacking: "500 MB of 1000 MB unpacked (50%)" });
    expect(list(unpack, "Downloads in progress")[0]!.progress).toEqual({ value: 50, text: "500 MB of 1000 MB unpacked (50%)" });
  });

  it("the Vietnamese page has the same row, in Vietnamese", async () => {
    const { setLanguage } = await import("../src/i18n.js");
    setLanguage("vi");
    try {
      const bs = withCam(cam({ state: "missing", active: undefined, provenance: undefined, installedCount: 0 }));
      expect(text(bs)).toContain("Trình duyệt (Camoufox)");
      expect(text(bs)).toContain("Thao tác với Camoufox");
      expect(text(bs)).toContain("Một bản tải lớn");
    } finally {
      setLanguage("en");
    }
  });

  it("the page's buttons are known targets, and the store adds the row without hiding the host's facts", async () => {
    const st = state({ runtimes: facts({ assets: [asset(), cam()] }) });
    expect(knownTarget("asset", "codemcp.runtimes.retry", "camoufox", st)).toBe(true);
    const base = { snapshot: () => snap(), gateway: () => Promise.resolve({}), identity: () => "ws1:x", approvals: () => ({ pending: [], history: [] }), features: () => state().features, now: () => NOW, setTimeout: () => 0, clearTimeout: () => undefined, log: () => undefined };
    const host = () => Promise.resolve({ ...facts() } as unknown as Record<string, unknown>);
    const row = { assets: [cam()], pending: [{ id: "camoufox", summary: "s", state: "running", startedAt: NOW }] };
    const both = new PresentationStore({ ...base, host, localAssets: () => Promise.resolve(row) } as StoreDeps);
    await both.fetch(["runtimes"]);
    expect(both.state().runtimes?.assets.map((a) => a.id)).toEqual(["bun", "camoufox"]);
    expect(both.state().runtimes?.pending.map((p) => p.id)).toEqual(["camoufox"]);
    const broken = new PresentationStore({ ...base, host, localAssets: () => Promise.reject(new Error("manager gone")) } as StoreDeps);
    await broken.fetch(["runtimes"]);
    expect(broken.state().runtimes?.assets.map((a) => a.id)).toEqual(["bun"]);
    expect(broken.state().runtimesError).toBeUndefined();
  });
});
