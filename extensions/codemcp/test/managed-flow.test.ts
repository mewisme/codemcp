import { describe, expect, it } from "vitest";
import {
  agentChoice, cancelAgent, checkReadiness, chooseBrowser, configureConnector, copyResult, disableManaged, enableManaged, setMaxAgents, setProfileFolder, showAgents, validateAppId, validateConnectorName, type ManagedFlowDeps, type ManagedFlowUi,
} from "../src/ui/managed-flow.js";
import { managedTerms, parseManagedAgent, parseManagedStatus, type ManagedStatus } from "../src/ui/managed.js";
import { AGENT, OFF, RESULT, STATUS, agent } from "./support/managed.js";
import { info, snap, state } from "./support/ui-state.js";

/** Test double: a scripted gateway and editor UI that record every call, so what was and was not asked can be asserted. */
function rig(over: { status?: Record<string, unknown>; agents?: Record<string, unknown>[] } = {}) {
  const calls: [string, Record<string, unknown>][] = [];
  const said: string[] = [];
  const asked: { kind: string; title: string; detail: string }[] = [];
  const copied: string[] = [];
  const opened: string[] = [];
  const progress: string[] = [];
  const script = { confirm: true, inputs: [] as (string | undefined)[], choice: undefined as unknown, gatewayError: undefined as ((m: string, p: Record<string, unknown>) => Error | undefined) | undefined, cancel: { state: "cancelled", confirmed: true } as Record<string, unknown> };
  const facts = { status: parseManagedStatus(over.status ?? STATUS) as ManagedStatus | undefined, agents: over.agents ?? [AGENT] };
  const ui: ManagedFlowUi = {
    choose: async (title, _p, items) => { asked.push({ kind: "choose", title, detail: items.map((i) => i.label).join("|") }); return script.choice as never; },
    confirm: async (title, detail, button) => { asked.push({ kind: "confirm", title, detail: `${detail} [${button}]` }); return script.confirm; },
    input: async (o) => { asked.push({ kind: "input", title: o.title, detail: o.prompt }); const v = script.inputs.shift(); if (v !== undefined && o.validate(v)) return undefined; return v; },
    info: (m) => said.push(`info: ${m}`),
    warn: (m) => said.push(`warn: ${m}`),
    copy: async (t) => { copied.push(t); },
    progress: async (title, work) => { progress.push(title); return work(); },
  };
  const d: ManagedFlowDeps = {
    gateway: async (m, p) => {
      calls.push([m, p]);
      const e = script.gatewayError?.(m, p);
      if (e) throw e;
      if (m === "agents.managed.list") return { agents: facts.agents, total: facts.agents.length, offset: 0 };
      if (m === "agents.managed.get") { const a = facts.agents.find((x) => x["id"] === p["agentId"]); if (!a) throw new Error("no such managed agent"); return a; }
      if (m === "agents.managed.cancel") return { agentId: p["agentId"], ...script.cancel };
      if (m === "managed.check") return { ready: false, readiness: [{ id: "signedIn", ok: false, detail: "login screen" }], diagnostics: {}, lastCheckedMs: 5 };
      if (m === "managed.configure") {
        const base = facts.status!;
        facts.status = { ...base, enabled: p["enabled"] === undefined ? base.enabled : p["enabled"] === true, config: { ...base.config, ...(typeof p["adapter"] === "string" ? { adapter: p["adapter"] as "installed" } : {}), ...(typeof p["connectorName"] === "string" ? { connectorName: p["connectorName"] } : {}) } };
      }
      return {};
    },
    ui,
    state: () => state({ snapshot: snap(), info: info(), managed: facts.status }),
    refresh: async () => undefined,
    openAgent: (id) => { opened.push(id); },
    now: () => 10_000_000,
  };
  return { d, calls, said, asked, script, copied, opened, progress, facts, methods: () => calls.map((c) => c[0]) };
}
const off = { ...OFF, config: { ...OFF.config, connectorName: "CodeMCP" } };

describe("enabling managed agents", () => {
  it("shows the terms with the exact wording, sends nothing before consent, and then sends acknowledgeTerms with the enable", async () => {
    const r = rig({ status: off });
    await enableManaged(r.d);
    const confirm = r.asked.find((a) => a.kind === "confirm")!;
    expect(confirm.detail).toContain(managedTerms());
    expect(confirm.detail).toMatch(/\[I understand, enable\]$/);
    expect(managedTerms()).toBe("Managed agents automate chatgpt.com in a browser. OpenAI's Terms of Use do not permit automated use of ChatGPT. This is your decision and your risk; it can stop working whenever ChatGPT's page changes. CodeMCP never signs in for you and never automates CAPTCHA, MFA or passkeys.");
    expect(r.calls).toEqual([["managed.configure", { enabled: true, acknowledgeTerms: true }]]);
    expect(r.said[0]).toMatch(/Managed agents are on/);
    expect(r.said[0]).toMatch(/Nothing was opened or sent/);
  });
  it("sends nothing when the terms are declined or dismissed", async () => {
    const r = rig({ status: off });
    r.script.confirm = false;
    await enableManaged(r.d);
    expect(r.calls).toEqual([]);
    expect(r.said).toEqual([]);
  });
  it("asks for the connector name first when there is none, and never asks about terms if that is dismissed", async () => {
    const r = rig({ status: OFF });
    r.script.inputs = [undefined];
    await enableManaged(r.d);
    expect(r.asked.map((a) => a.kind)).toEqual(["input"]);
    expect(r.calls).toEqual([]);
    const ok = rig({ status: OFF });
    ok.script.inputs = ["  My Connector "];
    await enableManaged(ok.d);
    expect(ok.calls).toEqual([["managed.configure", { enabled: true, acknowledgeTerms: true, connectorName: "My Connector" }]]);
  });
  it("shows what the gateway said when it refuses, and says nothing is on", async () => {
    const r = rig({ status: off });
    r.script.gatewayError = (m) => (m === "managed.configure" ? new Error("connectorName must be text\u202e of at most 64 characters") : undefined);
    await enableManaged(r.d);
    expect(r.said).toEqual(["warn: Managed agents were not turned on: connectorName must be text⟦U+202E⟧ of at most 64 characters"]);
  });
  it("says it is already on without asking anything", async () => {
    const r = rig();
    await enableManaged(r.d);
    expect(r.asked).toEqual([]);
    expect(r.calls).toEqual([]);
    expect(r.said).toEqual(["info: Managed agents are already on."]);
  });
  it("refuses to guess when the gateway has not reported the state", async () => {
    const r = rig();
    r.facts.status = undefined;
    await enableManaged(r.d);
    expect(r.calls).toEqual([]);
    expect(r.said[0]).toMatch(/^warn:/);
  });
});

describe("disabling, checking and settings", () => {
  it("turns off only after a confirmation that says running agents are not stopped by it", async () => {
    const r = rig({ status: { ...STATUS, agents: { running: 2, queued: 1, total: 5 } } });
    expect(await disableManaged(r.d)).toBe(true);
    expect(r.asked[0]!.detail).toMatch(/3 agents are still running or queued and are not stopped by this/);
    expect(r.calls).toEqual([["managed.configure", { enabled: false }]]);
    const declined = rig();
    declined.script.confirm = false;
    expect(await disableManaged(declined.d)).toBe(false);
    expect(declined.calls).toEqual([]);
  });
  it("checks readiness behind a progress notification and says it is not ready, with the first failing item", async () => {
    const r = rig();
    r.facts.status = parseManagedStatus({ ...STATUS, ready: false, readiness: STATUS.readiness.map((x) => (x.id === "signedIn" ? { ...x, ok: false } : x)) });
    await checkReadiness(r.d);
    expect(r.progress).toHaveLength(1);
    expect(r.methods()).toEqual(["managed.check"]);
    expect(r.said[0]).toBe("warn: Managed agents are not ready: you are not signed in to ChatGPT. Open the Control Center → Managed Agents for each check.");
  });
  it("does not run the check while managed agents are off", async () => {
    const r = rig({ status: off });
    await checkReadiness(r.d);
    expect(r.calls).toEqual([]);
    expect(r.said[0]).toMatch(/Turn managed agents on/);
  });
  it("sets the connector and an optional app id, clearing the id when it is left empty", async () => {
    const r = rig();
    r.script.inputs = ["Acme MCP", ""];
    await configureConnector(r.d);
    expect(r.calls).toEqual([["managed.configure", { connectorName: "Acme MCP", connectorAppId: null }]]);
    const both = rig();
    both.script.inputs = ["Acme MCP", "app_123:x/y"];
    await configureConnector(both.d);
    expect(both.calls).toEqual([["managed.configure", { connectorName: "Acme MCP", connectorAppId: "app_123:x/y" }]]);
    const dismissed = rig();
    dismissed.script.inputs = ["Acme MCP", undefined];
    await configureConnector(dismissed.d);
    expect(dismissed.calls).toEqual([]);
  });
  it("validates the connector name and app id like the gateway", () => {
    expect(validateConnectorName("")).toMatch(/Enter/);
    expect(validateConnectorName("x".repeat(65))).toMatch(/64/);
    expect(validateConnectorName("a\nb")).toMatch(/one line/);
    expect(validateConnectorName("Acme")).toBeUndefined();
    expect(validateAppId("")).toBeUndefined();
    expect(validateAppId("a b")).toMatch(/letters/);
    expect(validateAppId("x".repeat(129))).toMatch(/at most 128/);
  });
  it("chooses the browser and says to sign in yourself; choosing the current one changes nothing", async () => {
    const r = rig();
    r.script.choice = "installed";
    await chooseBrowser(r.d);
    expect(r.calls).toEqual([["managed.configure", { adapter: "installed" }]]);
    expect(r.said[0]).toMatch(/Sign in to ChatGPT there yourself/);
    const same = rig();
    same.script.choice = "integrated";
    await chooseBrowser(same.d);
    expect(same.calls).toEqual([]);
    const dismissed = rig();
    await chooseBrowser(dismissed.d);
    expect(dismissed.calls).toEqual([]);
  });
  it("sets the profile folder as given and clears it when empty", async () => {
    const r = rig();
    r.script.inputs = ["  C:\\Users\\me\\chrome profile  "];
    await setProfileFolder(r.d);
    expect(r.calls).toEqual([["managed.configure", { userDataDir: "C:\\Users\\me\\chrome profile" }]]);
    const clear = rig();
    clear.script.inputs = [""];
    await setProfileFolder(clear.d);
    expect(clear.calls).toEqual([["managed.configure", { userDataDir: null }]]);
  });
  it("offers 1 to 4 agents and sends the choice", async () => {
    const r = rig();
    r.script.choice = 4;
    await setMaxAgents(r.d);
    expect(r.asked[0]!.detail).toBe("1|2|3|4");
    expect(r.calls).toEqual([["managed.configure", { maxAgents: 4 }]]);
  });
});

describe("the agents list and cancel", () => {
  it("lists agents with their state and opens the chosen one in the Control Center", async () => {
    const r = rig({ agents: [AGENT, agent({ id: "magent-0002", parentId: "magent-0001", depth: 1, state: "fencing", summary: "Child <b>task</b>" })] });
    r.script.choice = "magent-0002";
    await showAgents(r.d);
    expect(r.asked[0]!.detail).toBe("2 managed agents|Audit the build scripts|↳ Child <b>task</b>");
    expect(r.opened).toEqual(["magent-0002"]);
    const choice = agentChoice(parseManagedAgent(agent({ state: "fencing", statusReason: "attempt lost" }))!, 10_000_000);
    expect(choice.description).toBe("Recovering: stopping the old attempt · attempt 1 · turn 1");
    expect(choice.detail).toContain("Managed (autonomous)");
    expect(choice.detail).toContain("attempt lost");
  });
  it("does nothing on Escape and says so plainly when there is nothing to list", async () => {
    const r = rig();
    await showAgents(r.d);
    expect(r.opened).toEqual([]);
    const none = rig({ agents: [] });
    await showAgents(none.d);
    expect(none.said[0]).toMatch(/No managed agent has run yet/);
    const offRig = rig({ status: off });
    await showAgents(offRig.d);
    expect(offRig.methods()).toEqual([]);
  });
  it("cancels only after the confirmation and reports a confirmed cancel as such", async () => {
    const r = rig();
    await cancelAgent(r.d, "magent-0001");
    expect(r.asked[0]).toMatchObject({ kind: "confirm", title: "Cancel the managed agent “Audit the build scripts”?" });
    expect(r.methods()).toEqual(["agents.managed.get", "agents.managed.cancel"]);
    expect(r.said).toEqual(["info: Cancelled: CodeMCP confirmed the agent ended and its chat tab is closed."]);
  });
  it("does not call cancel when the confirmation is declined", async () => {
    const r = rig();
    r.script.confirm = false;
    await cancelAgent(r.d, "magent-0001");
    expect(r.methods()).toEqual(["agents.managed.get"]);
    expect(r.said).toEqual([]);
  });
  it("never says stopped while the gateway reports fencing or unknown", async () => {
    for (const [s, re] of [["fencing", /not confirmed yet/], ["unknown", /outcome is unknown/]] as const) {
      const r = rig();
      r.script.cancel = { state: s, confirmed: false };
      await cancelAgent(r.d, "magent-0001");
      expect(r.said).toHaveLength(1);
      expect(r.said[0]).toMatch(/^warn:/);
      expect(r.said[0]).toMatch(re);
      expect(r.said[0]!.toLowerCase()).not.toMatch(/stopped|ended and its chat tab is closed/);
    }
  });
  it("does not offer or send a cancel for an agent that is already over, or a forged id", async () => {
    const r = rig({ agents: [agent({ state: "completed", result: RESULT })] });
    await cancelAgent(r.d, "magent-0001");
    expect(r.methods()).toEqual(["agents.managed.get"]);
    expect(r.said[0]).toMatch(/already ended \(completed\)/);
    const forged = rig();
    await cancelAgent(forged.d, "agent-1; drop");
    expect(forged.methods()).toEqual([]);
    expect(forged.said[0]).toMatch(/no longer exists/);
  });
  it("from the Command Palette picks among the cancellable agents only", async () => {
    const r = rig({ agents: [AGENT, agent({ id: "magent-0002", state: "completed" }), agent({ id: "magent-0003", state: "idle" })] });
    r.script.choice = undefined;
    await cancelAgent(r.d, undefined);
    expect(r.asked[0]!.detail).toBe("Audit the build scripts|Audit the build scripts");
    expect(r.methods()).toEqual(["agents.managed.list"]);
    const only = rig({ agents: [agent({ state: "completed" })] });
    await cancelAgent(only.d, undefined);
    expect(only.said[0]).toMatch(/No managed agent is running or waiting/);
  });
  it("copies the canonical result and never the untrusted reply", async () => {
    const r = rig({ agents: [agent({ state: "completed", result: RESULT, lastVisibleReply: { text: "UNTRUSTED REPLY", atMs: 1, untrusted: true } })] });
    await copyResult(r.d, "magent-0001");
    expect(r.copied).toEqual(["# Report\n- one\n- two"]);
    expect(r.said[0]).toMatch(/CodeMCP has not verified it/);
    const none = rig();
    await copyResult(none.d, "magent-0001");
    expect(none.copied).toEqual([]);
    expect(none.said[0]).toMatch(/nothing to copy/);
  });
});
