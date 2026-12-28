// The Browser hub commands: what they ask, what they send, and that nothing destructive happens without an explicit answer.
import { describe, expect, it } from "vitest";
import { closeSession, closeTab, createProfile, deleteProfile, grantProfile, openSessionViewer, restartSession, revokeProfile, setProfileMode, validateLabel, validatePrincipal, type BrowserHubDeps } from "../src/ui/browser-hub-flow.js";
import { grantRef, type BrowserHub, type ProfileRow, type SessionRow } from "../src/ui/browser-hub.js";
import { isDangerButton } from "../src/ui/danger-buttons.js";
import { state } from "./support/ui-state.js";

type Json = Record<string, unknown>;
const profile = (over: Partial<ProfileRow> = {}): ProfileRow => ({ profileId: "pt_a", kind: "tool-persisted", label: "Shop", headless: true, allowModeOverride: false, createdMs: 1, grants: [], liveSessions: [], open: false, ...over });
const session = (over: Partial<SessionRow> = {}): SessionRow => ({ sessionId: "br-1", owner: "oauth:abc", workspace: "w1", activeTabId: "t1", tabIds: ["t1", "t2"], profileId: "pt_a", profileKind: "tool-persisted", headless: true, createdMs: 1, lastUsedMs: 2, status: "ready", viewers: 0, controlled: false, ...over });

function rig(hub: Partial<BrowserHub> = {}, script: { confirm?: boolean; inputs?: (string | undefined)[]; choices?: ((items: { label: string; value?: unknown }[]) => unknown)[]; failGateway?: boolean; settings?: Record<string, unknown> } = {}) {
  const calls: [string, Json][] = [];
  const asked: { title: string; detail: string; button: string }[] = [];
  const said: string[] = [];
  const updates: [string, unknown][] = [];
  const viewed: string[] = [];
  const h: BrowserHub = { profiles: [], sessions: [], limits: undefined, status: undefined, camoufox: undefined, ...hub };
  const settings = { ...(script.settings ?? {}) };
  const d: BrowserHubDeps = {
    gateway: (m, p) => { calls.push([m, structuredClone(p)]); return script.failGateway ? Promise.reject(new Error("the gateway said no")) : Promise.resolve({}); },
    ui: {
      choose: (_t, _p, items) => { const pick = script.choices?.shift(); return Promise.resolve(pick ? (pick(items as never) as never) : undefined); },
      confirm: (title, detail, button) => { asked.push({ title, detail, button }); return Promise.resolve(script.confirm ?? false); },
      input: (o) => { const v = script.inputs?.shift(); return Promise.resolve(v !== undefined && o.validate(v) === undefined ? v : undefined); },
      info: (m) => { said.push(m); }, warn: (m) => { said.push(m); },
    },
    state: () => state({ browserHub: h }),
    refresh: () => Promise.resolve(),
    principals: () => [{ id: "oauth:abc", label: "Claude" }, { id: "local", label: "Local MCP" }],
    setting: <T>(k: string) => settings[k] as T | undefined,
    update: (k, v) => { updates.push([k, v]); settings[k] = v; return Promise.resolve(); },
    openViewer: (id) => { viewed.push(id); return Promise.resolve(); },
  };
  return { d, calls, asked, said, updates, viewed };
}
const pickValue = (v: unknown) => (items: { label: string; value?: unknown }[]) => items.find((i) => i.value === v)?.value;

describe("creating and deleting profiles", () => {
  it("needs a name and a mode, and creates nothing before both are answered", async () => {
    const r = rig({}, { inputs: ["Shop"], choices: [() => undefined] });
    await createProfile(r.d);
    expect(r.calls).toEqual([]);
    const ok = rig({}, { inputs: ["  Shop  "], choices: [pickValue(false)] });
    await createProfile(ok.d);
    expect(ok.calls).toEqual([["profiles.create", { label: "Shop", headless: false }]]);
    expect(validateLabel("")).toBeTruthy();
    expect(validateLabel("x".repeat(81))).toBeTruthy();
    expect(validateLabel("a\u0007b")).toBeTruthy();
    expect(validateLabel("Shop")).toBeUndefined();
  });
  it("deletes only after a confirmation that names the loss and the open sessions", async () => {
    const no = rig({ profiles: [profile({ liveSessions: ["br-1", "br-2"] })] }, { confirm: false });
    await deleteProfile(no.d, "pt_a");
    expect(no.calls).toEqual([]);
    expect(no.asked[0]?.detail).toContain("2 open sessions");
    expect(isDangerButton(no.asked[0]!.button)).toBe(true);
    const yes = rig({ profiles: [profile()] }, { confirm: true });
    await deleteProfile(yes.d, "pt_a");
    expect(yes.calls).toEqual([["profiles.delete", { profileId: "pt_a", confirm: true }]]);
    expect(yes.asked[0]?.detail).toContain("cannot be undone");
  });
  it("deletes a profile an earlier version left, after asking, and nothing that is gone", async () => {
    const r = rig({ profiles: [profile({ profileId: "pm_x", kind: "managed-agent" })] }, { confirm: true });
    await deleteProfile(r.d, "pt_gone");
    await deleteProfile(r.d, "../../x");
    await setProfileMode(r.d, "pm_x");
    expect(r.calls).toEqual([]);
    expect(r.asked).toEqual([]);
    await deleteProfile(r.d, "pm_x");
    expect(r.asked).toHaveLength(1);
    expect(r.calls).toEqual([["profiles.delete", { profileId: "pm_x", confirm: true }]]);
  });
  it("shows what the gateway said when a refusal happens, and nothing else changes", async () => {
    const r = rig({ profiles: [profile()] }, { confirm: true, failGateway: true });
    await deleteProfile(r.d, "pt_a");
    expect(r.said.join()).toContain("the gateway said no");
  });
});

describe("access", () => {
  it("grants a caller picked from the known ones, or typed, once", async () => {
    const r = rig({ profiles: [profile({ grants: ["local"] })] }, { choices: [pickValue("oauth:abc")] });
    await grantProfile(r.d, "pt_a");
    expect(r.calls).toEqual([["profiles.grant", { profileId: "pt_a", principal: "oauth:abc" }]]);
    let offered: string[] = [];
    const typed = rig({ profiles: [profile({ grants: ["local"] })] }, { inputs: [" someone "], choices: [(items) => { offered = items.map((i) => i.label); return items[items.length - 1]?.value; }] });
    await grantProfile(typed.d, "pt_a");
    expect(offered).toEqual(["Claude", "Type a caller id"]);
    expect(typed.calls).toEqual([["profiles.grant", { profileId: "pt_a", principal: "someone" }]]);
    expect(validatePrincipal("")).toBeTruthy();
    expect(validatePrincipal("x".repeat(121))).toBeTruthy();
  });
  it("does not grant twice", async () => {
    const r = rig({ profiles: [profile({ grants: ["oauth:abc"] })] }, { inputs: ["oauth:abc"], choices: [(items) => items[items.length - 1]?.value] });
    await grantProfile(r.d, "pt_a");
    expect(r.calls).toEqual([]);
  });
  it("revokes by the caller behind the reference, after a confirmation that counts the sessions it closes", async () => {
    const p = profile({ grants: ["oauth:abc", "local"], liveSessions: ["br-1"] });
    const sessions = [session({ owner: "oauth:abc" }), session({ sessionId: "br-2", owner: "local" })];
    const no = rig({ profiles: [p], sessions }, { confirm: false });
    await revokeProfile(no.d, `pt_a:${grantRef("oauth:abc")}`);
    expect(no.calls).toEqual([]);
    expect(no.asked[0]?.detail).toContain("1 open session");
    expect(isDangerButton(no.asked[0]!.button)).toBe(true);
    const yes = rig({ profiles: [p], sessions }, { confirm: true });
    await revokeProfile(yes.d, `pt_a:${grantRef("oauth:abc")}`);
    expect(yes.calls).toEqual([["profiles.revoke", { profileId: "pt_a", principal: "oauth:abc" }]]);
  });
  it("refuses a reference whose caller no longer has access", async () => {
    const r = rig({ profiles: [profile({ grants: ["local"] })] }, { confirm: true });
    await revokeProfile(r.d, `pt_a:${grantRef("oauth:abc")}`);
    await revokeProfile(r.d, "pt_a");
    expect(r.calls).toEqual([]);
  });
});

describe("modes", () => {
  it("changes the mode for the next launch without touching an open session", async () => {
    const r = rig({ profiles: [profile({ liveSessions: ["br-1"] })] }, { choices: [pickValue(false), pickValue(false)] });
    await setProfileMode(r.d, "pt_a");
    expect(r.calls).toEqual([["profiles.setMode", { profileId: "pt_a", headless: false, restart: false }]]);
    expect(r.asked).toEqual([]);
  });
  it("restarts only after a confirmation that says pages and state are lost", async () => {
    const declined = rig({ profiles: [profile({ liveSessions: ["br-1"] })] }, { choices: [pickValue(false), pickValue(true)], confirm: false });
    await setProfileMode(declined.d, "pt_a");
    expect(declined.calls).toEqual([]);
    expect(declined.asked[0]?.detail).toContain("unsaved state");
    const yes = rig({ profiles: [profile({ liveSessions: ["br-1"] })] }, { choices: [pickValue(false), pickValue(true)], confirm: true });
    await setProfileMode(yes.d, "pt_a");
    expect(yes.calls).toEqual([["profiles.setMode", { profileId: "pt_a", headless: false, restart: true }]]);
    expect(isDangerButton(yes.asked[0]!.button)).toBe(true);
  });
  it("sends nothing when the mode chosen is the one it already has", async () => {
    const r = rig({ profiles: [profile()] }, { choices: [pickValue(true)] });
    await setProfileMode(r.d, "pt_a");
    expect(r.calls).toEqual([]);
  });
  it("restarts a session in the other mode with the explicit state-loss warning, and never a private one", async () => {
    const s = session();
    const yes = rig({ profiles: [profile({ liveSessions: ["br-1"] })], sessions: [s] }, { confirm: true });
    await restartSession(yes.d, "br-1");
    expect(yes.asked[0]?.title).toContain("Headed");
    expect(yes.asked[0]?.detail).toMatch(/lost/);
    expect(yes.calls).toEqual([["profiles.setMode", { profileId: "pt_a", headless: false, restart: true }]]);
    const priv = rig({ sessions: [session({ profileId: null, profileKind: null })] }, { confirm: true });
    await restartSession(priv.d, "br-1");
    expect(priv.calls).toEqual([]);
    expect(priv.said.join()).toContain("private session");
  });
  it.each([
    ["a private session, which does have a profile id", session({ profileId: "pt_0a1b", profileKind: "tool-private" }), "private session"],
    ["a session on a profile the person did not make", session({ profileId: "pm_x", profileKind: "managed-agent" }), "no longer exists"],
  ])("refuses to restart %s before it asks, and never offers it in the picker", async (_name, s, why) => {
    const named = rig({ sessions: [s] }, { confirm: true });
    await restartSession(named.d, "br-1");
    expect(named.asked).toEqual([]);
    expect(named.calls).toEqual([]);
    expect(named.said.join()).toContain(why);
    const picked = rig({ sessions: [s] }, { confirm: true });
    await restartSession(picked.d, undefined);
    expect(picked.asked).toEqual([]);
    expect(picked.calls).toEqual([]);
    expect(picked.said.join()).toContain("private session");
  });
});

describe("sessions and tabs", () => {
  it("closes a session only after the person agrees, naming the loss", async () => {
    const no = rig({ sessions: [session()] }, { confirm: false });
    await closeSession(no.d, "br-1");
    expect(no.calls).toEqual([]);
    expect(isDangerButton(no.asked[0]!.button)).toBe(true);
    const yes = rig({ sessions: [session()] }, { confirm: true });
    await closeSession(yes.d, "br-1");
    expect(yes.calls).toEqual([["browser.session.close", { sessionId: "br-1" }]]);
    await closeSession(yes.d, "br-gone");
    expect(yes.calls).toHaveLength(1);
  });
  it("closes one tab of a session, never the last one", async () => {
    const yes = rig({ sessions: [session()] }, { confirm: true });
    await closeTab(yes.d, "br-1:t2");
    expect(yes.calls).toEqual([["browser.session.close", { sessionId: "br-1", tabId: "t2" }]]);
    const last = rig({ sessions: [session({ tabIds: ["t1"] })] }, { confirm: true });
    await closeTab(last.d, "br-1:t1");
    await closeTab(last.d, "br-1:t9");
    await closeTab(last.d, undefined);
    expect(last.calls).toEqual([]);
  });
  it("opens the viewer only for a session of the list", async () => {
    const r = rig({ sessions: [session(), session({ sessionId: "br-2" })] });
    await openSessionViewer(r.d, "br-1");
    await openSessionViewer(r.d, "br-9");
    expect(r.viewed).toEqual(["br-1"]);
  });
});

