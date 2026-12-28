// The Browser hub page, built only from what the gateway and the Asset Manager reported.
import { describe, expect, it } from "vitest";
import type { AssetFact } from "../src/workspace/runtimes-facts.js";
import { grantRef, parseHub, parseProfile, parseSession, type BrowserHub, type ProfileRow, type SessionRow } from "../src/ui/browser-hub.js";
import { ACTIONS, ROUTES } from "../src/ui/presentation/actions.js";
import type { Button } from "../src/ui/presentation/actions.js";
import type { Block, Item, Row } from "../src/ui/presentation/blocks.js";
import { BROWSER_TABS, browserBlocks, type BrowserTab } from "../src/ui/presentation/browser-page.js";
import { freshView, pageOf, topicsFor } from "../src/ui/presentation/pages.js";
import { applyUi, knownTarget } from "../src/ui/presentation/targets.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { snap, state } from "./support/ui-state.js";

/** The program as the Asset Manager reports it; `gone` is a program with no active install. */
const asset = (over: Partial<AssetFact> & { gone?: true } = {}): AssetFact => {
  const { gone, ...rest } = over;
  const base: AssetFact = { id: "camoufox", state: "ready", channel: "pinned", installedCount: 1, active: { tag: "v152", version: "152.0.4", size: 1, installedAt: 1 }, can: { retry: null, reinstall: null, cleanup: null }, ...rest };
  if (gone) delete base.active;
  return base;
};
const profile = (over: Partial<ProfileRow> = {}): ProfileRow => ({ profileId: "pt_a", kind: "tool-persisted", label: "Shop", headless: true, allowModeOverride: false, createdMs: 1, grants: [], liveSessions: [], open: false, ...over });
const session = (over: Partial<SessionRow> = {}): SessionRow => ({ sessionId: "br-1", owner: "oauth:abc", workspace: "w1", activeTabId: "t1", tabIds: ["t1"], profileId: null, profileKind: null, headless: true, createdMs: 1, lastUsedMs: 2, status: "ready", viewers: 0, controlled: false, ...over });
const hub = (over: Partial<BrowserHub> = {}): BrowserHub => ({ profiles: [], sessions: [], limits: { maxSessions: 8, maxPerOwner: 2, maxTabs: 10 }, status: { privateHeadless: true, sessions: [] }, camoufox: asset(), ...over });
const st = (h: BrowserHub | undefined, over = {}) => state({ browserHub: h, ...over });
const page = (s: ReturnType<typeof state>, tab: BrowserTab) => JSON.stringify(pageOf("browser", s, { ...freshView(), browserTab: tab }));
const flat = (blocks: Block[]): Block[] => blocks.flatMap((b) => (b.t === "split" ? [b, ...flat(b.primary), ...flat(b.detail)] : b.t === "disclosure" ? [b, ...flat(b.blocks)] : [b]));
const some = (...items: (Button | undefined)[]): Button[] => items.filter((b): b is Button => b !== undefined);
const buttons = (blocks: Block[]): Button[] => flat(blocks).flatMap((b) => (b.t === "buttons" ? b.items : b.t === "filters" ? (b.actions ?? []) : b.t === "list" ? b.items.flatMap((i: Item) => i.actions ?? []) : b.t === "rows" ? b.items.flatMap((r: Row) => some(r.button, r.go)) : b.t === "card" ? some(b.button, ...(b.buttons ?? []), b.link) : b.t === "heading" ? some(b.link) : []));
const headOf = (s: ReturnType<typeof state>) => pageOf("browser", s, freshView()).head;

describe("the Browser page keeps its route and becomes the Camoufox hub", () => {
  it("is still the browser route with Overview, Profiles, Sessions and Settings tabs wired to the tab action", () => {
    expect(ROUTES).toContain("browser");
    const blocks = pageOf("browser", st(hub()), freshView()).blocks;
    const tabs = blocks[0];
    expect(tabs).toMatchObject({ t: "filters", tabs: true });
    expect(tabs?.t === "filters" && tabs.items.map((i) => [i.label, i.action, i.target, i.active])).toEqual([["Overview", "ui.browser.tab", "overview", true], ["Profiles", "ui.browser.tab", "profiles", false], ["Sessions", "ui.browser.tab", "sessions", false], ["Settings", "ui.browser.tab", "settings", false]]);
    expect(BROWSER_TABS).toHaveLength(4);
    expect(topicsFor("browser")).toContain("browserHub");
  });
  it("switches tabs only to a tab that exists", () => {
    const s = st(hub());
    expect(applyUi("browser-tab", "sessions", s, freshView())?.browserTab).toBe("sessions");
    expect(applyUi("browser-tab", "backends", s, freshView())).toBeUndefined();
    expect(applyUi("browser-tab", undefined, s, freshView())).toBeUndefined();
  });
  it("names no legacy backend selector: no Integrated Browser, installed browser or Chrome control", () => {
    for (const tab of BROWSER_TABS) {
      const json = page(st(hub({ profiles: [profile()], sessions: [session()] })), tab);
      expect(json, tab).not.toMatch(/browser\.(chooseBackend|chooseInstalled|rescan|disableInstalled)|Integrated Browser|installed browser/i);
    }
  });
});

describe("Overview says honestly whether Camoufox can run", () => {
  it("is ready with its version, and the tools use it", () => {
    const j = page(st(hub()), "overview");
    expect(j).toContain("Camoufox is ready");
    expect(j).toContain("152.0.4 · Headless by default");
  });
  it("points to Runtimes & Assets when the program is missing, downloading, failed or unsupported, and never says ready", () => {
    for (const [a, words] of [[asset({ state: "missing", gone: true, installedCount: 0 }), "Not installed"], [asset({ state: "downloading", gone: true }), "Downloading"], [asset({ state: "failed", gone: true, error: { code: "x", message: "the digest did not match" } }), "the digest did not match"], [asset({ state: "unsupported", gone: true, unsupportedReason: "no build for this platform" }), "no build for this platform"]] as const) {
      const j = page(st(hub({ camoufox: a })), "overview");
      expect(j, a.state).toContain(words);
      expect(j, a.state).not.toContain("is ready");
    }
    const missing = browserBlocks(st(hub({ camoufox: asset({ state: "missing", gone: true }) })), "overview");
    expect(buttons(missing).some((b) => b.route === "runtimes" && b.primary === true)).toBe(true);
    // An unsupported platform has nothing to install: no install button.
    expect(buttons(browserBlocks(st(hub({ camoufox: asset({ state: "unsupported", gone: true }) })), "overview")).some((b) => b.primary === true)).toBe(false);
  });
  it("is offline-honest: a program that is ready but could not be rechecked says so", () => {
    expect(page(st(hub({ camoufox: asset({ offline: true }) })), "overview")).toContain("Ready (offline)");
  });
  it("disables Test until Camoufox is installed, and explains an unsupported platform instead of offering it", () => {
    const missing = st(hub({ camoufox: asset({ state: "missing" }) }));
    expect(headOf(missing)?.buttons?.find((b) => b.action === "browser.test")?.disabledReason).toBeTruthy();
    expect(page(missing, "overview")).not.toContain("do not use Camoufox yet");
    expect(headOf(st(hub()))?.buttons?.find((b) => b.action === "browser.test")?.disabledReason).toBeUndefined();
    const unsupported = headOf(st(hub({ camoufox: asset({ state: "unsupported", gone: true, unsupportedReason: "no build for this platform" }) })));
    expect(unsupported?.buttons).toBeUndefined();
    expect(unsupported?.note).toBe("no build for this platform");
  });
  it("shows one empty state without sessions, and a viewer row per session with them", () => {
    const empty = buttons(browserBlocks(st(hub()), "overview"));
    expect(empty.some((b) => b.action === "ui.browser.tab" && b.target === "profiles")).toBe(true);
    expect(empty.some((b) => b.action === "browser.viewer.open")).toBe(false);
    const live = browserBlocks(st(hub({ sessions: [session({ tabIds: ["t1", "t2"] })] })), "overview");
    expect(buttons(live).find((b) => b.action === "browser.viewer.open")?.target).toBe("br-1");
    expect(JSON.stringify(live)).toContain("2 tabs open");
  });
  it("says it is not attached, or still checking, instead of showing counts", () => {
    expect(page(st(undefined, { snapshot: snap({ link: { state: "stopped" } }) }), "overview")).toContain("Not tested in this window");
    expect(page(st(undefined), "overview")).toContain("Checking");
    expect(page(st(undefined, { browserHubError: "the gateway said no" }), "profiles")).toContain("the gateway said no");
  });
  it("offers Close all sessions only while a session exists", () => {
    expect(buttons(browserBlocks(st(hub()), "overview")).some((b) => b.action === "browser.closeAll")).toBe(false);
    expect(buttons(browserBlocks(st(hub({ sessions: [session()] })), "overview")).find((b) => b.action === "browser.closeAll")?.danger).toBe(true);
  });
});

describe("Profiles lists tool profiles with their actions and profiles of earlier versions with Delete only", () => {
  const managed = profile({ profileId: "pm_x", kind: "managed-agent", label: "chatgpt-web" });
  const mine = profile({ grants: ["oauth:abc", "local"], liveSessions: ["br-1"] });
  it("gives a tool profile create, grant, mode and delete, delete being the dangerous one", () => {
    const blocks = browserBlocks(st(hub({ profiles: [mine, managed] })), "profiles");
    const list = flat(blocks).find((b) => b.t === "list" && b.items.some((i) => i.id === "profile.pt_a"));
    expect(list?.t === "list" && list.items[0]?.actions?.map((a) => [a.action, a.target, a.danger ?? false])).toEqual([["browser.profile.grant", "pt_a", false], ["browser.profile.setMode", "pt_a", false], ["browser.profile.delete", "pt_a", true]]);
    expect(buttons(blocks).find((b) => b.action === "browser.profile.create")).toMatchObject({ primary: true });
  });
  it("lists a profile of an earlier version apart, and it can only be deleted", () => {
    const blocks = browserBlocks(st(hub({ profiles: [mine, managed] })), "profiles");
    const j = JSON.stringify(blocks);
    expect(j).toContain("pm_x");
    expect(j).toContain("Sign-in profile of an earlier version");
    expect(buttons(blocks).filter((b) => b.target === "pm_x").map((b) => [b.action, b.danger])).toEqual([["browser.profile.delete", true]]);
    const now = st(hub({ profiles: [mine, managed] }));
    expect(knownTarget("browserProfile", "codemcp.browser.profile.delete", "pm_x", now)).toBe(true);
    for (const c of ["grant", "setMode"]) expect(knownTarget("browserProfile", `codemcp.browser.profile.${c}`, "pm_x", now), c).toBe(false);
    expect(j).toContain("browser tools cannot use it");
  });
  it("shows one revoke button per grant that carries a hashed reference, not the caller text", () => {
    const blocks = browserBlocks(st(hub({ profiles: [mine] })), "profiles");
    const revokes = buttons(blocks).filter((b) => b.action === "browser.profile.revoke");
    expect(revokes.map((b) => b.target)).toEqual([`pt_a:${grantRef("oauth:abc")}`, `pt_a:${grantRef("local")}`]);
    for (const r of revokes) expect(decodeWebviewMessage({ type: "action", action: "browser.profile.revoke", target: r.target })).toBeDefined();
    expect(revokes.every((b) => b.danger === true)).toBe(true);
  });
  it("accepts a target only for a tool profile that exists, and a grant only while it is still there", () => {
    const s = st(hub({ profiles: [mine, managed] }));
    const check = (kind: Parameters<typeof knownTarget>[0], target: string) => knownTarget(kind, "c", target, s);
    expect(check("browserProfile", "pt_a")).toBe(true);
    expect(check("browserProfile", "pm_x")).toBe(false);
    expect(check("browserProfile", "pt_gone")).toBe(false);
    expect(check("browserGrant", `pt_a:${grantRef("local")}`)).toBe(true);
    expect(check("browserGrant", `pt_a:${grantRef("someone-else")}`)).toBe(false);
    expect(check("browserGrant", `pm_x:${grantRef("local")}`)).toBe(false);
    expect(knownTarget("browserProfile", "c", "pt_a", state())).toBe(false);
  });
});

describe("Sessions offers the viewer, recovery and honest disabled reasons", () => {
  it("opens the viewer for a session in either mode", () => {
    const blocks = browserBlocks(st(hub({ sessions: [session(), session({ sessionId: "br-2", headless: false })] })), "sessions");
    const viewers = buttons(blocks).filter((b) => b.action === "browser.viewer.open");
    expect(viewers.map((b) => [b.target, b.label, b.disabledReason !== undefined])).toEqual([["br-1", "Open the viewer", false], ["br-2", "Show the window", false]]);
  });
  it("restarts only a session that has a profile, naming the other mode; a private one cannot be restarted", () => {
    const s = st(hub({ sessions: [
      session({ profileId: "pt_a", profileKind: "tool-persisted" }),
      session({ sessionId: "br-2", profileId: "pt_0a1b", profileKind: "tool-private" }),
      session({ sessionId: "br-3", profileId: "pm_x", profileKind: "managed-agent" }),
    ] }));
    const restarts = buttons(browserBlocks(s, "sessions")).filter((b) => b.action === "browser.session.restart");
    expect(restarts[0]).toMatchObject({ target: "br-1", label: "Restart with a window" });
    expect(restarts[0]?.disabledReason).toBeUndefined();
    expect(restarts[1]?.disabledReason).toContain("private session");
    expect(restarts[2]?.disabledReason).toContain("no longer exists");
  });
  it("shows who controls a session and how many watch it, and closes only after the command asks", () => {
    const blocks = browserBlocks(st(hub({ sessions: [session({ controlled: true, viewers: 2 })] })), "sessions");
    const j = JSON.stringify(blocks);
    expect(j).toContain("You control it");
    expect(j).toContain("Watched in 2 live views");
    expect(ACTIONS["browser.session.close"]).toEqual({ kind: "command", command: "codemcp.browser.session.close", target: "browserSession" });
  });
  it("closes a tab by session and tab, never the last one", () => {
    const s = st(hub({ sessions: [session({ tabIds: ["t1", "t2"] }), session({ sessionId: "br-2", tabIds: ["t1"] })] }));
    const tabs = buttons(browserBlocks(s, "sessions")).filter((b) => b.action === "browser.session.closeTab");
    expect(tabs.map((b) => [b.target, b.disabledReason !== undefined])).toEqual([["br-1:t1", false], ["br-1:t2", false], ["br-2:t1", true]]);
    expect(knownTarget("browserTab", "c", "br-1:t2", s)).toBe(true);
    expect(knownTarget("browserTab", "c", "br-1:t9", s)).toBe(false);
    expect(knownTarget("browserSession", "c", "br-9", s)).toBe(false);
  });
});

describe("Settings", () => {
  it("shows the settings form first, then the gateway's limits, and has no button that switches the engine or the mode", () => {
    const form = { formId: "settings.camoufox", title: "Browser", fields: [] } as never;
    const blocks = browserBlocks(st(hub()), "settings", new Map([["settings.camoufox", form]]));
    const j = JSON.stringify(blocks);
    expect(blocks.find((b) => b.t === "form")).toBeDefined();
    expect(j).toMatch(/"k":"Sessions at once","v":"8"/);
    expect(j).not.toContain("browser.useCamoufox");
    expect(j).not.toContain("browser.setPrivateMode");
  });
  it("reports a fact the gateway did not send as not reported, not as a guess", () => {
    const j = page(st(hub({ limits: undefined, status: undefined })), "settings");
    expect(j).toContain("Not reported");
  });
});

describe("what the page never carries", () => {
  it("shows hostile profile and caller text as bounded text without control characters", () => {
    const evil = `<img src=x onerror=alert(1)>\u0007\u202E${"A".repeat(300)}`;
    const s = st(hub({ profiles: [profile({ label: evil, grants: [evil] })], sessions: [session({ owner: evil })] }));
    for (const tab of BROWSER_TABS) {
      const j = page(s, tab);
      expect(j.length, tab).toBeLessThan(20_000);
      expect(j, tab).not.toMatch(/\\u0007|\u202E/);
      expect(j, tab).not.toMatch(/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/);
    }
  });
});

describe("the owner answers are read strictly", () => {
  it("drops a row that is not what was promised and keeps the rest", () => {
    expect(parseProfile({ profileId: "pt_a", kind: "tool-persisted", label: "x", headless: true, grants: [] })).toMatchObject({ profileId: "pt_a" });
    expect(parseProfile({ profileId: "../etc", kind: "tool-persisted", label: "x", headless: true })).toBeUndefined();
    expect(parseProfile({ profileId: "pt_a", kind: "mystery", label: "x", headless: true })).toBeUndefined();
    expect(parseProfile({ profileId: "pt_a", kind: "tool-persisted", label: "x", headless: "yes" })).toBeUndefined();
    expect(parseSession({ sessionId: "br-1", owner: "o", activeTabId: "t1", tabIds: ["t1"] })).toMatchObject({ headless: null, viewers: 0, controlled: false });
    expect(parseSession({ sessionId: "br 1", owner: "o", activeTabId: "t1", tabIds: [] })).toBeUndefined();
    const parsed = parseHub({ profiles: [{ profileId: "pt_a", kind: "tool-persisted", label: "x", headless: false }, 5] }, { sessions: [{ sessionId: "br-1", owner: "o", activeTabId: "t1", tabIds: ["t1"] }, null], limits: { maxSessions: 8, maxPerOwner: 2, maxTabs: 10 } }, undefined, undefined);
    expect(parsed?.profiles).toHaveLength(1);
    expect(parsed?.sessions).toHaveLength(1);
    expect(parsed?.limits).toEqual({ maxSessions: 8, maxPerOwner: 2, maxTabs: 10 });
    expect(parseHub({}, {}, undefined, undefined)).toBeUndefined();
  });
});
