import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MANAGED_STATES, STATE_INFO, parseManagedAgent, parseManagedAgentPage, parseManagedStatus, type ManagedAgent, type ManagedStatus } from "../src/ui/managed.js";
import { ACTIONS, ROUTES, type Button } from "../src/ui/presentation/actions.js";
import type { Block } from "../src/ui/presentation/blocks.js";
import { MAX_SHOWN_RESULT, clip, inTreeOrder, managedBadge, managedRow, managedView } from "../src/ui/presentation/managed-page.js";
import { freshView, pageOf, shellOf, topicsFor } from "../src/ui/presentation/pages.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { workspaceRows } from "../src/ui/presentation/sidebar.js";
import { PresentationStore, type StoreDeps } from "../src/ui/presentation/store.js";
import { applyUi, knownTarget } from "../src/ui/presentation/targets.js";
import { AGENT, CONFIG, OFF, READY_ITEMS, RESULT, STATUS, agent } from "./support/managed.js";
import { NOW, snap, state } from "./support/ui-state.js";
import { manifestText } from "./support/manifest.js";

const here = dirname(fileURLToPath(import.meta.url));
const status = (over: Record<string, unknown> = {}): ManagedStatus => parseManagedStatus({ ...STATUS, ...over })!;
const failing = (id: string, over: Record<string, unknown> = {}): ManagedStatus => status({ ready: false, readiness: READY_ITEMS.map((r) => (r.id === id ? { ...r, ok: false, detail: `${id} is broken` } : r)), ...over });
const rows = (...raw: Record<string, unknown>[]) => parseManagedAgentPage({ agents: raw, total: raw.length, offset: 0 })!;
const ag = (over: Record<string, unknown> = {}): ManagedAgent => parseManagedAgent(agent(over))!;
const page = (st = state()) => pageOf("managed", st, freshView());
/** The details tab of one agent: its own page, not a pane beside the list. */
const detailPage = (st = state(), selected = "magent-0001") => pageOf("managed.detail", st, { ...freshView(), selectedManaged: selected });
const gridOf = (bs: Block[]) => { const g = flat(bs).find((b) => b.t === "grid" && b.label === "Managed agents"); return g && g.t === "grid" ? g : undefined; };
const flat = (bs: Block[]): Block[] => bs.flatMap((b) => b.t === "disclosure" ? [b, ...flat(b.blocks)] : b.t === "split" ? [b, ...flat(b.primary), ...flat(b.detail)] : [b]);
const buttons = (bs: Block[]): Button[] => flat(bs).flatMap((b) => (b.t === "buttons" ? b.items : b.t === "banner" ? (b.actions ?? []) : b.t === "list" ? b.items.flatMap((i) => i.actions ?? []) : []));
const listOf = (bs: Block[], label: string) => { const l = flat(bs).find((b) => b.t === "list" && b.label === label); return l && l.t === "list" ? l.items : []; };
const allText = (bs: Block[]): string => JSON.stringify(bs);
const on = (over: Record<string, unknown> = {}, agents = rows(AGENT)) => state({ managed: status(over), managedAgents: agents });
const readinessRows = (st: ReturnType<typeof state>) => {
  const table = flat(page(st).blocks).find((b) => b.t === "grid" && b.label === "Readiness checklist");
  return table?.t === "grid" ? table.rows : [];
};

describe("the setup status is honest", () => {
  it.each([
    [OFF, "Not enabled", "neutral"],
    [STATUS, "Ready", "ok"],
  ])("%#: %s", (raw, label, tone) => {
    expect(managedBadge(parseManagedStatus(raw)!)).toMatchObject({ label, tone });
  });
  it.each([
    ["enabled", "Not ready: managed agents are off"],
    ["browser", "Not ready: the Integrated Browser is not available"],
    ["signedIn", "Not ready: you are not signed in to ChatGPT"],
    ["connector", "Not ready: connector “CodeMCP” is not verified"],
    ["storage", "Not ready: managed agent storage has a problem"],
  ])("a failing %s says %s", (id, label) => {
    expect(managedBadge(failing(id))).toMatchObject({ label, tone: "warn" });
  });
  it("is never Ready when the gateway says it is not, even if every item passed", () => {
    expect(managedBadge(status({ ready: false })).label).toMatch(/^Not ready/);
  });
  it("is an error, not Ready, while storage reports a problem", () => {
    expect(managedBadge(status({ storageError: "disk full" }))).toMatchObject({ tone: "error", label: "Not ready: managed agent storage has a problem" });
  });
  it("is unknown while detached, checking before the first answer, and unavailable after a failure", () => {
    expect(managedView(state({ snapshot: snap({ link: { state: "stopped" } }), managed: status() })).badge.label).toMatch(/^Unknown/);
    expect(managedView(state()).badge.label).toBe("Checking…");
    expect(managedView(state({ managedError: "boom" })).badge.label).toBe("Unavailable");
  });
});

describe("the Managed agents page: setup", () => {
  const items = readinessRows;
  it("lists the five checks in a compact table, retaining failed details and translating known labels", () => {
    const st = state({ managed: failing("signedIn") });
    expect(items(st).map((i) => [i.cells[0]?.text, i.cells[1]?.text, i.cells[2]?.text])).toEqual([
      ["Managed agents enabled", "Passed", ""],
      ["Browser (VS Code Integrated Browser)", "Passed", ""],
      ["Signed in to ChatGPT", "Failed", "signedIn is broken"],
      ["Connector “CodeMCP” verified", "Passed", ""],
      ["Storage", "Passed", ""],
    ]);
    expect(items(state({ managed: status({ config: { ...CONFIG, adapter: "installed" } }) }))[1]!.cells[0]?.text).toBe("Browser (Chrome profile)");
  });
  it("shows an item the gateway did not report as not reported, never as passed", () => {
    const st = state({ managed: status({ readiness: READY_ITEMS.filter((r) => r.id !== "connector") }) });
    expect(items(st)[3]!.cells[1]).toMatchObject({ text: "Not reported", tone: "neutral" });
  });
  it("offers Enable with the terms visible while off, and Disable while on", () => {
    const off = page(state({ managed: parseManagedStatus(OFF) }));
    expect(buttons(off.blocks).map((b) => b.label)).toContain("Enable");
    expect(buttons(off.blocks).find((b) => b.label === "Enable")).toMatchObject({ action: "managed.enable", primary: true });
    expect(allText(off.blocks)).toContain("OpenAI's Terms of Use do not permit automated use of ChatGPT");
    const check = buttons(off.blocks).find((b) => b.label === "Check readiness")!;
    expect(check.disabledReason).toBe("Turn managed agents on first.");
    const running = page(on());
    expect(buttons(running.blocks).find((b) => b.label === "Disable")?.action).toBe("managed.disable");
    expect(buttons(running.blocks).find((b) => b.label === "Enable")).toBeUndefined();
    expect(buttons(running.blocks).find((b) => b.label === "Check readiness")?.disabledReason).toBeUndefined();
  });
  it("shows the settings as one editable form (not as facts plus four native prompts), and keeps Enable and Check readiness as they were", () => {
    const form = { formId: "managed.config", schemaVersion: 1, title: "Managed agents settings", revision: "r", canSave: true, fields: [] };
    const withForm = pageOf("managed", on(), freshView(), new Map([["managed.config", form]]));
    expect(withForm.blocks.some((b) => b.t === "form" && b.form.formId === "managed.config")).toBe(true);
    expect(flat(withForm.blocks).some((b) => b.t === "facts" && b.items.some((i) => i.k === "Connector"))).toBe(false);
    const labels = buttons(withForm.blocks).map((b) => b.label);
    expect(labels).toEqual(expect.arrayContaining(["Disable", "Check readiness"]));
    for (const gone of ["Set connector…", "Choose browser…", "Chrome profile folder…", "Agents at once…"]) expect(labels).not.toContain(gone);
  });
  it("surfaces a storage error and a storage reset as banners", () => {
    const text = allText(page(on({ storageError: "disk full", storageReset: "moved aside" })).blocks);
    expect(text).toContain("Managed agent storage has a problem");
    expect(text).toContain("Earlier managed agents were reset");
  });
  it("says why the page is empty when the gateway could not answer", () => {
    const p = page(state({ managedError: "the gateway sent a managed agents state this editor could not read" }));
    expect(allText(p.blocks)).toContain("could not read");
    expect(buttons(p.blocks).map((b) => b.label)).not.toContain("Enable");
  });
});

describe("the Managed agents page: agents", () => {
  it("shows every state as its own word with its one-line meaning, and never needs-your-action", () => {
    for (const s of MANAGED_STATES) {
      const row = gridOf(page(on({}, rows(agent({ state: s })))).blocks)?.rows[0];
      expect(row!.cells[1], s).toMatchObject({ text: STATE_INFO[s].label, tone: STATE_INFO[s].tone });
      expect(JSON.stringify(row), s).not.toMatch(/needs your action|needs you/i);
    }
  });
  it("shows a Dashboardcn distribution of gateway-reported agent states, not a redundant one-line facts card", () => {
    const st = on({ agents: { running: 2, queued: 1, total: 11 } });
    const blocks = page(st).blocks;
    const chart = blocks.find((b) => b.t === "chart" && b.label === "Agents");
    expect(chart).toMatchObject({ t: "chart", kind: "shares", summary: "2 running, 1 queued, 11 in total" });
    if (chart?.t !== "chart") throw new Error("Agent distribution missing");
    expect(chart.items.map((it) => [it.label, it.value, it.tone])).toEqual([
      ["Running", 2, "ok"],
      ["Queued", 1, "warn"],
      ["Not running", 8, "neutral"],
    ]);
    expect(blocks.some((b) => b.t === "facts" && b.items.some((i) => i.k === "Agents"))).toBe(false);
  });

  it("lists parents before their children, labels each as managed (autonomous) and shows attempt, turn, response time, retry reason and ingress", () => {
    const st = on({}, rows(agent({ id: "magent-0003", parentId: "magent-0001", depth: 1, state: "backoff", statusReason: "attempt lost", attempt: 2, turn: 3, summary: "child" }), agent({ id: "magent-0002", summary: "other root" }), AGENT));
    const rowsOf = gridOf(page(st).blocks)!.rows;
    expect(rowsOf.map((r) => r.cells[0]!.text)).toEqual(["other root", "Audit the build scripts", "↳ child"]);
    const child = rowsOf.find((r) => r.cells[0]!.text === "↳ child")!;
    expect(child.cells[1]).toMatchObject({ text: "Recovering: waiting to retry", tone: "warn" });
    expect(child.cells[2]!.text).toBe("ChatGPT Web");
    expect(child.cells[3]!.text).toBe("Attempt 2 · turn 3");
    expect(child.cells[5]!.text).toBe("1m ago");
    expect(child.select).toEqual({ label: "Details", action: "ui.managed.select", target: "magent-0003" });
    // the reason and the parent are on the details tab, not crowded into the table
    const tab = JSON.stringify(detailPage(st, "magent-0003").blocks);
    expect(tab).toContain("attempt lost");
    expect(tab).toContain("magent-0001");
  });
  it("keeps a long managed-agent summary whole in the details tab", () => {
    const title = "Analyze workspace metadata and report results ".repeat(14);
    const st = on({}, rows(agent({ summary: title })));
    expect(gridOf(page(st).blocks)!.rows[0]!.cells[0]!.text.length).toBeGreaterThan(0);
    expect(detailPage(st).blocks[0]).toMatchObject({ t: "heading", text: title.trim() });
  });
  it("offers Delete only for an agent that never ran, as a row action and in its details", () => {
    const never = on({}, rows(agent({ state: "queued", attempt: 0 }), agent({ id: "magent-0002", state: "working", attempt: 1 }), agent({ id: "magent-0003", state: "cancelled", attempt: 0 }), agent({ id: "magent-0004", state: "failed", attempt: 2 })));
    const g = gridOf(page(never).blocks)!;
    const del = (id: string) => g.rows.find((r) => r.id === `managed.${id}`)!.actions;
    expect(del("magent-0001")).toEqual([{ label: "Delete", icon: "trash", action: "managed.delete", target: "magent-0001", danger: true }]);
    expect(del("magent-0003")?.[0]).toMatchObject({ action: "managed.delete" });
    expect(del("magent-0002")).toBeUndefined();
    expect(del("magent-0004")).toBeUndefined();
    expect(buttons(detailPage(never).blocks).some((b) => b.action === "managed.delete")).toBe(true);
    expect(buttons(detailPage(never, "magent-0002").blocks).some((b) => b.action === "managed.delete")).toBe(false);
  });
  it("orders children after their parent and treats a child whose parent is not listed as a root", () => {
    const a = ag({ id: "magent-1" }), b = ag({ id: "magent-2", parentId: "magent-1", depth: 1 }), c = ag({ id: "magent-3", parentId: "magent-9", depth: 1 }), d = ag({ id: "magent-4", parentId: "magent-2", depth: 2 });
    expect(inTreeOrder([d, c, b, a]).map((x) => x.id)).toEqual(["magent-3", "magent-1", "magent-2", "magent-4"]);
    const loop = [ag({ id: "magent-1", parentId: "magent-2" }), ag({ id: "magent-2", parentId: "magent-1" })];
    expect(inTreeOrder(loop)).toHaveLength(2); // a corrupt cycle neither hangs nor drops rows
  });
  it("points to Chat Tasks separately and never merges them", () => {
    const p = page(on());
    expect(buttons(p.blocks).find((b) => b.label === "Open Chat Tasks")).toMatchObject({ route: "agents" });
    expect(allText(p.blocks)).toContain("Chat tasks (you send and paste)");
    expect(pageOf("agents", state({ managed: status(), managedAgents: rows(AGENT) }), freshView()).blocks.some((b) => JSON.stringify(b).includes("magent-"))).toBe(false);
  });
  it("shows no list while managed agents are off and an honest empty state when none ran", () => {
    expect(listOf(page(state({ managed: parseManagedStatus(OFF) })).blocks, "Managed agents")).toEqual([]);
    expect(allText(page(state({ managed: parseManagedStatus(OFF) })).blocks)).toContain("there is no list");
    const none = page(state({ managed: status(), managedAgents: rows() }));
    expect(allText(none.blocks)).toContain("No managed agent has run yet");
    const failed = page(state({ managed: status(), managedAgentsError: "list failed" }));
    expect(allText(failed.blocks)).toContain("Managed agents unavailable");
    expect(readinessRows(state({ managed: status(), managedAgentsError: "list failed" }))).toHaveLength(5); // the setup stays usable
  });
  it("counts rows the editor could not read instead of hiding them", () => {
    const withBad = parseManagedAgentPage({ agents: [AGENT, { id: "x" }], total: 2, offset: 0 })!;
    expect(allText(page(state({ managed: status(), managedAgents: withBad })).blocks)).toContain("1 could not be read and are not shown");
  });
});

describe("the details of one agent", () => {
  const completed = (extra: Record<string, unknown> = {}) => on({}, rows(agent({ state: "completed", result: RESULT, ...extra })));
  const detailOf = (st: ReturnType<typeof state>) => detailPage(st).blocks;
  const block = (bs: Block[], label: string) => flat(bs).find((b) => (b.t === "pre" || b.t === "steps") && b.label === label);

  it("shows progress, checkpoint, journal and events from the agent", () => {
    const text = allText(detailOf(on()));
    expect(text).toContain("Reading package.json");
    expect(text).toContain("Listing scripts");
    expect(text).toContain("decision: use npm");
    expect(flat(detailOf(on())).some((b) => b.t === "facts" && b.items.some((i) => i.k === "Checkpoint" && i.v === "Saved"))).toBe(true);
    expect(text).toContain("Events");
  });
  it("keeps the canonical result and the untrusted reply in separate blocks and never mixes their text", () => {
    const st = completed({ lastVisibleReply: { text: "UNTRUSTED-REPLY-TEXT", atMs: NOW - 1000, untrusted: true } });
    const bs = detailOf(st);
    const result = block(bs, "Result");
    const reply = block(bs, "Last visible ChatGPT reply");
    expect(result && result.t === "pre" ? result.text : "").toBe("# Report\n- one\n- two");
    expect(JSON.stringify(result)).not.toContain("UNTRUSTED-REPLY-TEXT");
    expect(reply && reply.t === "pre" ? reply.text : "").toBe("UNTRUSTED-REPLY-TEXT");
    // the reply lives only inside a collapsed disclosure named for what it is
    const outside = bs.filter((b) => b.t !== "disclosure");
    expect(JSON.stringify(outside)).not.toContain("UNTRUSTED-REPLY-TEXT");
    const d = flat(bs).find((b) => b.t === "disclosure" && b.summary === "Last visible ChatGPT reply (untrusted, not the result)");
    expect(d && d.t === "disclosure" ? d.open : "missing").toBeUndefined();
    expect(JSON.stringify(d)).toContain("it is not the result");
    expect(allText(bs)).toContain("Reported by the child agent through agent_complete.");
  });
  it("never shows the reply as a result when there is no canonical result", () => {
    const bs = detailOf(on());
    expect(allText(bs)).toContain("No result has been reported yet.");
    expect(block(bs, "Result")).toBeUndefined();
    expect(block(bs, "Last visible ChatGPT reply")).toBeDefined();
    expect(buttons(bs).find((b) => b.label === "Copy result")).toBeUndefined();
  });
  it("offers only the actions that are valid: Cancel while it is not over, Copy result only with a result, Open in Operations always", () => {
    const labels = (st: ReturnType<typeof state>) => buttons(detailOf(st)).map((b) => b.label).filter((l) => ["Cancel agent", "Copy result", "Open in Operations"].includes(l));
    expect(labels(on())).toEqual(["Cancel agent", "Open in Operations"]);
    expect(labels(completed())).toEqual(["Copy result", "Open in Operations"]);
    expect(labels(on({}, rows(agent({ state: "idle", result: RESULT }))))).toEqual(["Cancel agent", "Copy result", "Open in Operations"]);
    const cancel = buttons(detailOf(on())).find((b) => b.label === "Cancel agent")!;
    expect(cancel).toMatchObject({ action: "managed.cancel", target: "magent-0001", danger: true });
    expect(buttons(detailOf(on())).find((b) => b.label === "Open in Operations")).toMatchObject({ route: "operations" });
    for (const s of MANAGED_STATES.filter((x) => STATE_INFO[x].terminal)) expect(labels(on({}, rows(agent({ state: s })))), s).not.toContain("Cancel agent");
  });
  it("offers no Retry or Send: the parent controls those", () => {
    const text = buttons(detailOf(on())).map((b) => b.label.toLowerCase()).join(" ");
    expect(text).not.toMatch(/retry|send|revive|paste/);
  });
  it("neutralises hostile text: bidi and control characters are escaped, and nothing is markup", () => {
    const hostile = "<img src=x onerror=alert(1)>\u202e evil\u0007";
    const st = completed({ summary: hostile, result: { ...RESULT, summary: hostile, resultMarkdown: `${hostile}\n\u2066hidden\u2069` }, lastVisibleReply: { text: hostile, atMs: 1, untrusted: true }, statusReason: hostile, progress: { hasCheckpoint: false, reasoning: [hostile] }, scopes: ["read"] });
    const text = allText(detailPage(st).blocks);
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/[\u202e\u2066\u2069\u0007]|\\u0007/);
    expect(text).toContain("⟦U+202E⟧");
    expect(text).toContain("⟦U+2066⟧");
    expect(text).toContain("⟦U+0007⟧");
    // markup stays inert text in a text field; the renderer only ever draws text
    for (const file of [["src", "webview", "control-center", "blocks.tsx"], ["src", "webview-legacy", "control-center.ts"]]) {
      const render = readFileSync(join(here, "..", ...file), "utf8");
      expect(render).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML|document\.write|DOMParser/);
    }
  });
  it("cuts a very long result at a character boundary and says Copy result copies all of it", () => {
    const long = "😀".repeat(MAX_SHOWN_RESULT);
    const out = clip(long, MAX_SHOWN_RESULT);
    expect(out.cut).toBe(true);
    expect(out.text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    const bs = detailPage(completed({ result: { ...RESULT, resultMarkdown: "x".repeat(MAX_SHOWN_RESULT + 5) } })).blocks;
    const pre = block(bs, "Result");
    expect(pre && pre.t === "pre" ? pre.text.length : 0).toBe(MAX_SHOWN_RESULT);
    expect(allText(bs)).toContain("Copy result copies all of it");
  });
  it("falls back to the list row until the details arrive, then prefers them", () => {
    const st = state({ managed: status(), managedAgents: rows(AGENT) });
    expect(allText(detailPage(st).blocks)).toContain("Audit the build scripts");
    const withDetail = state({ managed: status(), managedAgents: rows(AGENT), managedDetail: ag({ progress: { hasCheckpoint: true, reasoning: ["Fresh line"] } }) });
    expect(allText(detailPage(withDetail).blocks)).toContain("Fresh line");
    expect(allText(detailPage(state({ managed: status(), managedAgents: rows(), managedDetailError: "no such managed agent" })).blocks)).toContain("Details unavailable");
  });
  it("words the provenance of a result the gateway did not call child-attested", () => {
    const st = completed({ result: { ...RESULT, provenance: "verified-by-oracle" } });
    const text = allText(detailPage(st).blocks);
    expect(text).not.toContain("Reported by the child agent through agent_complete.");
    expect(text).toContain("CodeMCP has not verified this result");
  });
});

describe("selection, targets and forged messages", () => {
  const st = on();
  it("selects an agent that is listed, toggles it off, and refuses an unknown or malformed id", () => {
    const sel = applyUi("select-managed", "magent-0001", st, freshView())!;
    expect(sel.selectedManaged).toBe("magent-0001");
    expect(applyUi("select-managed", "magent-0001", st, sel)!.selectedManaged).toBeUndefined();
    expect(applyUi("select-managed", "magent-9999", st, freshView())).toBeUndefined();
    expect(applyUi("select-managed", "agent-1", st, freshView())).toBeUndefined();
    expect(applyUi("select-managed", undefined, st, freshView())).toBeUndefined();
  });
  it("lets a button target only an agent the page listed", () => {
    expect(knownTarget("managedAgent", "codemcp.managed.cancel", "magent-0001", st)).toBe(true);
    expect(knownTarget("managedAgent", "codemcp.managed.cancel", "magent-0002", st)).toBe(false);
    expect(knownTarget("managedAgent", "codemcp.managed.cancel", "oauth-1", st)).toBe(false);
    expect(knownTarget("managedAgent", "codemcp.managed.cancel", "magent-0001", state())).toBe(false);
  });
  it("decodes the new messages strictly", () => {
    expect(decodeWebviewMessage({ type: "navigate", route: "managed" })).toEqual({ type: "navigate", route: "managed" });
    expect(decodeWebviewMessage({ type: "action", action: "managed.enable" })).toEqual({ type: "action", action: "managed.enable" });
    expect(decodeWebviewMessage({ type: "action", action: "managed.cancel", target: "magent-0001" })).toEqual({ type: "action", action: "managed.cancel", target: "magent-0001" });
    expect(decodeWebviewMessage({ type: "action", action: "ui.managed.select", target: "magent-0001" })).toEqual({ type: "action", action: "ui.managed.select", target: "magent-0001" });
    for (const m of [
      { type: "action", action: "managed.cancel" }, { type: "action", action: "managed.copyResult" },
      { type: "action", action: "managed.cancel", target: "magent-1; rm" }, { type: "action", action: "managed.cancel", target: "../x" },
      { type: "action", action: "managed.enable", acknowledgeTerms: true }, { type: "action", action: "managed.configure" },
      { type: "action", action: "managed.enable", target: 1 }, { type: "navigate", route: "managed.agents" },
    ]) expect(decodeWebviewMessage(m), JSON.stringify(m)).toBeUndefined();
  });
  it("never lets the page carry the terms acknowledgement: enabling is a command that asks in the editor", () => {
    expect(ACTIONS["managed.enable"]).toEqual({ kind: "command", command: "codemcp.managed.enable" });
    expect(ACTIONS["managed.cancel"]).toEqual({ kind: "command", command: "codemcp.managed.cancel", target: "managedAgent" });
    expect(ACTIONS["managed.copyResult"]).toEqual({ kind: "command", command: "codemcp.managed.copyResult", target: "managedAgent" });
  });
  it("fetches the managed facts for the page and for no other", () => {
    expect(topicsFor("managed")).toEqual(["managed"]);
    expect(topicsFor("managed.detail")).toEqual(["managed", "managedDetail"]);
    expect(topicsFor("backends")).toEqual(["managed", "endpoints"]);
    for (const r of ROUTES.filter((x) => x !== "managed" && x !== "managed.detail" && x !== "backends")) expect(topicsFor(r), r).not.toContain("managed");
  });
});

describe("the commands", () => {
  const manifest = JSON.parse(manifestText(join(here, "..", "package.json"))) as { contributes: { commands: { command: string; title: string }[]; menus: Record<string, { command: string; when?: string }[]> } };
  const contributed = new Map(manifest.contributes.commands.map((c) => [c.command, c.title]));
  it("contributes the six managed-agent commands with plain titles, plus the settings the page buttons reach", () => {
    for (const c of ["enable", "disable", "check", "showAgents", "cancel", "configureConnector"]) expect(contributed.has(`codemcp.managed.${c}`), c).toBe(true);
    for (const c of ["chooseBrowser", "setProfile", "setMaxAgents", "copyResult", "delete"]) expect(contributed.has(`codemcp.managed.${c}`), c).toBe(true);
    expect(contributed.get("codemcp.managed.enable")).toBe("Enable Managed Agents");
    expect(contributed.get("codemcp.managed.cancel")).toBe("Cancel Managed Agent");
  });
  it("reaches only contributed managed commands from the page", () => {
    const managed = Object.entries(ACTIONS).flatMap(([id, spec]) => (id.startsWith("managed.") && spec.kind === "command" ? [spec.command] : []));
    expect(managed).toHaveLength(10);
    for (const c of managed) expect(contributed.has(c), c).toBe(true);
  });
  it("puts only read-only and navigation commands on the sidebar row's menu", () => {
    const menu = manifest.contributes.menus["view/item/context"]!.filter((m) => m.when?.includes("ws.managed"));
    expect(menu.map((m) => m.command).sort()).toEqual(["codemcp.managed.check", "codemcp.managed.showAgents"]);
  });
});

describe("the navigation and the sidebar", () => {
  it("adds one Managed Agents destination under Integrations, without a needs-you count", () => {
    const nav = shellOf(on(), "overview").nav;
    const item = nav[1]!.items.find((i) => i.route === "managed")!;
    expect(item).toMatchObject({ label: "Managed Agents", icon: "robot", active: false });
    expect(item.badge).toBeUndefined();
    expect(shellOf(on(), "managed").nav.flatMap((g) => g.items).filter((i) => i.active).map((i) => i.route)).toEqual(["managed"]);
  });
  it("has no row before the gateway reported, then one row with the state and the running count", () => {
    expect(managedRow(state())).toBeUndefined();
    expect(workspaceRows(state()).map((n) => n.id)).not.toContain("ws.managed");
    expect(managedRow(state({ managed: parseManagedStatus(OFF) }))).toMatchObject({ description: "Not enabled", tone: "neutral" });
    expect(managedRow(on({ agents: { running: 2, queued: 1, total: 6 } }))).toMatchObject({ description: "Ready · 2 running · 1 queued", tone: "ok" });
    expect(managedRow(on({ agents: { running: 0, queued: 0, total: 0 } }))?.description).toBe("Ready · none running");
    expect(managedRow(on({ ready: false }))?.tone).toBe("warn");
    const row = workspaceRows(on()).find((n) => n.id === "ws.managed")!;
    expect(row).toMatchObject({ label: "Managed agents", context: "ws.managed", command: { command: "codemcp.controlCenter.open", args: ["managed"] } });
  });
  it("leaves the Operations row exactly as it was", () => {
    const before = workspaceRows(state()).find((n) => n.id === "ws.operations");
    const after = workspaceRows(on({ agents: { running: 3, queued: 0, total: 3 } })).find((n) => n.id === "ws.operations");
    expect(after).toEqual(before);
  });
});

describe("the managed topics in the store", () => {
  function store(gateway: StoreDeps["gateway"]) {
    const calls: [string, Record<string, unknown>][] = [];
    const s = new PresentationStore({
      snapshot: () => snap(), gateway: async (m, p) => { calls.push([m, p]); return gateway(m, p); }, host: async () => ({}), identity: () => "w1", approvals: () => ({ pending: [], history: [] }),
      features: () => ({ remoteName: undefined, appName: "x", uiKind: "desktop", trusted: true, api: {} }), now: () => NOW, setTimeout: () => 0, clearTimeout: () => undefined, log: () => undefined,
    });
    return { s, calls };
  }
  it("asks for the list only while managed agents are on", async () => {
    const off = store(async (m) => (m === "managed.status" ? OFF : {}));
    await off.s.fetch(["managed"]);
    expect(off.calls.map((c) => c[0])).toEqual(["managed.status"]);
    expect(off.s.state().managed).toMatchObject({ enabled: false });
    const onS = store(async (m) => (m === "managed.status" ? STATUS : { agents: [AGENT], total: 1, offset: 0 }));
    await onS.s.fetch(["managed"]);
    expect(onS.calls).toEqual([["managed.status", {}], ["agents.managed.list", { offset: 0, limit: 100 }]]);
    expect(onS.s.state().managedAgents?.agents.map((a) => a.id)).toEqual(["magent-0001"]);
  });
  it("reports hostile or unreadable answers as errors, never as state", async () => {
    const bad = store(async () => ({ enabled: "yes" }));
    await bad.s.fetch(["managed"]);
    expect(bad.s.state().managed).toBeUndefined();
    expect(bad.s.state().managedError).toMatch(/could not read/);
    const refused = store(async () => { throw new Error("managed agents are not available"); });
    await refused.s.fetch(["managed"]);
    expect(refused.s.state().managedError).toMatch(/not available/);
  });
  it("keeps the setup when only the list fails", async () => {
    const f = store(async (m) => { if (m === "managed.status") return STATUS; throw new Error("list refused"); });
    await f.s.fetch(["managed"]);
    expect(f.s.state().managed?.enabled).toBe(true);
    expect(f.s.state().managedAgents).toBeUndefined();
    expect(f.s.state().managedAgentsError).toMatch(/list refused/);
  });
  it("asks for the details of the selected agent only, and not at all without one", async () => {
    const f = store(async (m) => (m === "agents.managed.get" ? AGENT : {}));
    await f.s.fetch(["managedDetail"]);
    expect(f.calls).toEqual([]);
    f.s.setManagedSelected("magent-0001");
    await f.s.fetch(["managedDetail"]);
    expect(f.calls).toEqual([["agents.managed.get", { agentId: "magent-0001" }]]);
    expect(f.s.state().managedDetail?.id).toBe("magent-0001");
  });
  it("shows an unreadable detail as an error", async () => {
    const f = store(async () => ({ id: "x" }));
    f.s.setManagedSelected("magent-0001");
    await f.s.fetch(["managedDetail"]);
    expect(f.s.state().managedDetail).toBeUndefined();
    expect(f.s.state().managedDetailError).toMatch(/could not read/);
  });
});