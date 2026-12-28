// @vitest-environment happy-dom
import { cleanup, click, find, key, mount, posted, settle, type } from "./support/dom";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Block, FindEntry, NavGroup, Page, Shell } from "../src/ui/presentation/blocks";
import type { Route } from "../src/ui/presentation/actions";
import { receive } from "../src/lib/host-state";
import { App } from "../src/webview/control-center/App";
import { Blocks } from "../src/webview/control-center/blocks";

const PAGES: [Route, NavGroup["id"], string][] = [["overview", "overview", "Overview"], ["settings", "system", "Settings"], ["capabilities", "integrations", "Capabilities"], ["tools.activity", "work", "Activity"]];
const shell = (at: Route): Shell => ({
  headline: "", tone: "ok", workspace: { name: "demo", status: "Active", tone: "ok", icon: "folder" },
  activity: { trigger: { status: "Ready", tone: "ok", icon: "pass" }, links: [], rows: [{ id: "gateway", label: "Gateway", value: "Ready", tone: "ok", icon: "pass", route: "overview" }] },
  nav: PAGES.map(([route, id, label]) => ({ id, label, icon: "file", description: "", items: [{ route, label, icon: "file", active: route === at }] })),
  find: PAGES.map(([route, group, title]): FindEntry => ({ id: route, group, trail: [title], title, text: "", route })),
});
const search: Block = { t: "toolbar", label: "Bar", search: { label: "Search", value: "" } };

let seq = 0;
let visit = 0;
let now = Date.UTC(2030, 0, 1);
/** What the host sends; `asked` is a page the person or a link asked for, else a background redraw. */
const show = (route: Route, o: { asked?: boolean; blocks?: Block[] } = {}): Promise<void> => settle(() => {
  if (o.asked === true) visit++;
  const page: Page = { route, title: PAGES.find(([r]) => r === route)![2], blocks: o.blocks ?? [{ t: "text", text: `body of ${route}` }], visit };
  receive({ type: "state", seq: ++seq, shell: shell(route), page });
});
const focused = (): string => { const el = document.activeElement as HTMLElement | null; return el?.dataset["key"] ?? el?.id ?? ""; };
const hidden = (): boolean => find(".cc-content-inner > .contents").hasAttribute("hidden");
const finding = (): boolean => document.querySelector(".cc-find") !== null;

beforeEach(() => {
  // Two presses inside 350 ms are one: each test starts a second later.
  vi.useFakeTimers({ toFake: ["Date"], now: (now += 1000) });
});
afterEach(async () => { await cleanup(); vi.useRealTimers(); });

describe("Find a page", () => {
  const openIndex = async (): Promise<void> => {
    await mount(createElement(App));
    await show("overview", { asked: true });
    await click('[data-key="find:open"]');
    expect(finding()).toBe(true);
    expect(hidden()).toBe(true);
    posted.length = 0;
  };

  it("gives way to the page already shown when that page is asked for, and stays open over a redraw", async () => {
    await openIndex();
    await show("overview");
    expect(finding()).toBe(true);
    await click('[data-key="nav:overview"]');
    expect(posted).toEqual([{ type: "navigate", route: "overview" }]);
    await show("overview", { asked: true });
    expect(finding()).toBe(false);
    expect(hidden()).toBe(false);
  });

  it("moves the focus to the title of the chosen page, also when that page was behind it", async () => {
    for (const route of ["settings", "overview"] as const) {
      await openIndex();
      await type('[data-key="find:input"]', PAGES.find(([r]) => r === route)![2]);
      await click(`[data-key="find:${route}"]`);
      expect(posted).toEqual([{ type: "navigate", route }]);
      await show(route, { asked: true });
      await new Promise((done) => { requestAnimationFrame(done); });
      expect(finding()).toBe(false);
      expect(focused(), route).toBe("page-title");
      await cleanup();
    }
  });

  it("gives the focus back to its button when it is left without choosing", async () => {
    await openIndex();
    await key('[data-key="find:input"]', "Escape");
    await new Promise((done) => { requestAnimationFrame(done); });
    expect(finding()).toBe(false);
    expect(focused()).toBe("find:open");
  });
});

describe("the page", () => {
  it("is busy only until the first state, notices included", async () => {
    const { at } = await mount(createElement(App));
    if (at.querySelector(".cc-toast") === null) expect(at.querySelector('[aria-busy="true"]')).not.toBeNull();
    await show("overview", { asked: true });
    expect(find(".cc-toast").closest("[aria-busy]")).toBeNull();
  });

  it("keeps the reader where they are for a chosen run, and moves to the title when another page opens", async () => {
    const go: Block = { t: "rows", label: "Runs", items: [{ id: "r1", title: "Run", go: { label: "Run", action: "ui.subagent.run", target: "r1" } }] };
    await mount(createElement(App));
    await show("overview", { asked: true, blocks: [go] });
    const row = find(".cc-row-hit");
    row.focus();
    await click(".cc-row-hit");
    await show("overview", { blocks: [go] });
    expect(document.activeElement).toBe(row);
    vi.setSystemTime((now += 1000));
    await click('[data-key="nav:overview"]');
    await show("settings", { asked: true });
    expect(focused()).toBe("page-title");
  });

  it("drops a search typed just before it is left, and sends one that is not", async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    await mount(createElement(App));
    await show("tools.activity", { asked: true, blocks: [search] });
    posted.length = 0;
    await type('[data-key="search"]', "grep");
    await show("capabilities", { asked: true, blocks: [search] });
    await settle(() => { vi.advanceTimersByTime(1000); });
    expect(posted).toEqual([]);
    expect((find('[data-key="search"]') as HTMLInputElement).value).toBe("");
    await type('[data-key="search"]', "bun");
    await settle(() => { vi.advanceTimersByTime(1000); });
    expect(posted).toEqual([{ type: "filter", value: "bun" }]);
  });
});

describe("what a reader unfolded", () => {
  const fold = (id: string, count: number): Block => ({ t: "disclosure", id: `t.${id}`, summary: `${id} · ${count}`, blocks: [{ t: "rows", label: id, items: [{ id, title: id }] }] });
  const draw = (blocks: Block[]) => createElement(Blocks, { blocks });
  const isOpen = (id: string): boolean => [...document.querySelectorAll<HTMLElement>('[data-key^="disclosure:"]')].find((el) => el.textContent!.startsWith(id))!.getAttribute("aria-expanded") === "true";

  it("stays open itself, not the fold that takes its place", async () => {
    const history: Block = { t: "disclosure", id: "t.History", summary: "History", blocks: [{ t: "text", text: "x" }] };
    const { redraw } = await mount(draw([fold("Assumptions", 1), fold("Sources", 1), history]));
    await click('[data-key="disclosure:Assumptions · 1"]');
    await redraw(draw([fold("Risks", 1), fold("Assumptions", 1), fold("Sources", 1), history]));
    expect(["Risks", "Assumptions", "Sources", "History"].map(isOpen)).toEqual([false, true, false, false]);
  });

  it("stays open when the count in its summary changes", async () => {
    const { redraw } = await mount(draw([fold("Findings", 1), fold("Notes", 1)]));
    await click('[data-key="disclosure:Findings · 1"]');
    await redraw(draw([fold("Findings", 2), fold("Notes", 1)]));
    expect(isOpen("Findings")).toBe(true);
    expect(isOpen("Notes")).toBe(false);
  });

  it("shows all of the text it was opened on, not of one that arrives before it", async () => {
    const pre = (label: string): Block => ({ t: "pre", label, collapsible: true, text: Array.from({ length: 40 }, (_, i) => `${label} ${i}`).join("\n") });
    const { at, redraw } = await mount(draw([pre("Result")]));
    await click('[data-key="payload:expand"]');
    expect(at.textContent).toContain("Result 39");
    await redraw(draw([pre("Arguments"), pre("Result")]));
    expect(at.textContent).toContain("Result 39");
    expect(at.textContent).not.toContain("Arguments 39");
  });
});
