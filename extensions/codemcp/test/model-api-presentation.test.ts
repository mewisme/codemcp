// The Models & Providers section and the endpoint facts it is built from: what is read strictly, what a person may type, which
// targets a button may carry, and that no secret reaches a block.
import { describe, expect, it } from "vitest";
import { parseEndpointTest, parseEndpoints, validateBaseUrl, validateSecret } from "../src/ui/model-api.js";
import { ACTIONS } from "../src/ui/presentation/actions.js";
import type { Block, GridRow } from "../src/ui/presentation/blocks.js";
import { applyEndpointsNav, endpointsBlocks, profileBadge } from "../src/ui/presentation/endpoints-page.js";
import { freshView, pageOf } from "../src/ui/presentation/pages.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { knownTarget, targetArg } from "../src/ui/presentation/targets.js";
import type { UiState } from "../src/ui/models.js";
import { ENDPOINT, ENDPOINTS, HEALTHY, RECORDED } from "./support/model-api.js";
import { state } from "./support/ui-state.js";

const KEY = "codemcp.endpoint.openai.account.main";
const endpoints = (raw: Record<string, unknown> = ENDPOINTS) => parseEndpoints(raw)!;
const withProfile = (over: Record<string, unknown>) => ({ ...ENDPOINTS, endpoints: [{ ...ENDPOINT, ...over }] });
const flat = (bs: Block[]): Block[] => bs.flatMap((b) => (b.t === "split" ? [...flat(b.primary), ...flat(b.detail)] : [b]));
const open = (over: Partial<UiState> = {}): Block[] => flat(endpointsBlocks(state({ endpoints: endpoints(), ...over }), { id: "openai" }));
const rows = (bs: Block[], label: string): GridRow[] => bs.flatMap((b) => (b.t === "grid" && b.label === label ? b.rows : []));
const actions = (bs: Block[]) => bs.flatMap((b) => (b.t === "buttons" ? b.items : b.t === "banner" ? (b.actions ?? []) : b.t === "grid" ? b.rows.flatMap((r) => r.actions ?? []) : []));

describe("endpoint facts", () => {
  it("shows what the real gateway reports: each account's key and health, and the models", () => {
    const real = parseEndpoints(RECORDED as unknown as Record<string, unknown>)!;
    expect(real.endpoints[0]!.accounts.map((a) => [a.label, a.health.state, a.hasKey])).toEqual([["main", "healthy", true], ["spare", "nokey", false]]);
    const bs = flat(endpointsBlocks(state({ endpoints: real }), { id: "contract" }));
    expect(rows(bs, "Accounts of contract").map((r) => r.cells.slice(0, 2).map((c) => c.text))).toEqual([["main · up to 2", "Saved and sent"], ["spare · up to 1", "No key"]]);
    expect(rows(bs, "Models of contract").map((r) => r.cells[0]!.text)).toEqual(["contract-model-a", "contract-model-b", "manual-model"]);
  });
  it("reads endpoints strictly and never a secret field", () => {
    const e = endpoints();
    expect(e.endpoints[0]!.accounts.map((a) => [a.label, a.health.state, a.hasKey])).toEqual([["main", "healthy", true], ["spare", "cooling", true]]);
    expect(e.workloads.coding.map((r) => [r.model, r.effort])).toEqual([["gpt-x", "high"], ["local-7b", null]]);
    expect(JSON.stringify(e)).not.toMatch(/apiKey|"secret"|"key"|"value"/);
    expect(parseEndpoints(withProfile({ family: "gemini" }))).toBeUndefined();
    expect(parseEndpoints(withProfile({ accounts: [{ ...HEALTHY, label: "" }] }))).toBeUndefined();
  });
  it("cuts the long message of a provider instead of losing the whole list", () => {
    const long = `${"x".repeat(499)}\u{1F600}${"y".repeat(100)}`;
    const e = parseEndpoints(withProfile({ accounts: [{ ...HEALTHY, health: { state: "disabled", reason: long, inFlight: 0 }, discovery: { state: "failed", errorClass: "auth", message: long } }] }));
    // No half of a character is left at the cut.
    expect(e?.endpoints[0]?.accounts[0]).toMatchObject({ health: { state: "disabled", reason: "x".repeat(499) }, discovery: { message: "x".repeat(499) } });
    expect(parseEndpointTest({ ok: false, errorClass: "auth", message: long })?.message).toBe("x".repeat(499));
    expect(parseEndpoints(withProfile({ accounts: [{ ...HEALTHY, health: { state: "disabled", reason: 7, inFlight: 0 } }] }))).toBeUndefined();
  });
  it.each([["https://api.example.com/v1", undefined], ["http://localhost:8080/v1", undefined], ["http://api.example.com", "https"], ["https://u:p@api.example.com", "user name"], ["https://api.example.com/?k=1", "query"], ["not a url", "web address"], ["", "address"]])("checks the address %s", (input, problem) => {
    const r = validateBaseUrl(input);
    if (problem === undefined) expect(r).toBeUndefined(); else expect(r).toContain(problem);
  });
  it("accepts secrets of the right shape only", () => {
    expect(validateSecret("sk-abc")).toBeUndefined();
    expect(validateSecret("two\nlines")).toBeDefined();
    expect(validateSecret("   ")).toBeDefined();
  });
});

describe("Models & Providers", () => {
  it("says where a profile is between saved, delivered, discovered and ready", () => {
    const label = (over: Record<string, unknown>, saved: string[] = []) => profileBadge(state({ endpointSecrets: { saved, issues: [] } }), endpoints(withProfile(over)).endpoints[0]!).label;
    expect(label({ state: "noKey" })).toBe("Needs a key");
    expect(label({ state: "noKey" }, [KEY])).toBe("Saved, not sent");
    expect(label({ state: "delivered" })).toBe("Key delivered");
    expect(label({ state: "discovered" })).toBe("No usable model");
    expect(label({ state: "ready" })).toBe("Ready");
    expect(label({ state: "ready", accounts: [{ ...HEALTHY, discovery: { state: "stale", fetchedAt: 1, modelCount: 2 } }] })).toBe("Ready, list out of date");
  });
  it("shows the accounts with their key and health, a cooling one with its time left, and the models", () => {
    const bs = open();
    expect(rows(bs, "Accounts of openai").map((r) => r.cells.slice(0, 3).map((c) => c.text))).toEqual([["main · up to 4", "Saved and sent", "Healthy · 1 running"], ["spare · up to 2", "Saved and sent", "Cooling down for 2m"]]);
    expect(rows(bs, "Models of openai").map((r) => r.cells[0]!.text)).toEqual(["gpt-x", "local-7b"]);
  });
  it("marks an account with no key, and one whose key is saved here but not sent", () => {
    const noKey = endpoints(withProfile({ accounts: [{ ...HEALTHY, hasKey: false }], headers: [] }));
    const account = (saved: string[]) => rows(open({ endpoints: noKey, endpointSecrets: { saved, issues: [] } }), "Accounts of openai")[0]!;
    const remove = (r: GridRow) => r.actions?.find((a) => a.action === "models.account.removeKey")?.disabledReason;
    expect(account([]).cells[1]).toMatchObject({ text: "No key", tone: "warn" });
    expect(remove(account([]))).toBeDefined();
    expect(account([KEY]).cells[1]!.text).toBe("Saved, not sent yet");
    expect(remove(account([KEY]))).toBeUndefined();
  });
  it("offers a retry for leftover secrets and says why a key was not sent", () => {
    const bs = open({ endpointSecrets: { saved: [], issues: [{ what: "the API key of account main", why: "gateway said no" }], orphans: ["codemcp.endpoint.gone.account.main"] } });
    expect(actions(bs).map((a) => a.action)).toContain("models.cleanup.retry");
    expect(JSON.stringify(bs)).toContain("the API key of account main: gateway said no");
  });
  it("marks destructive buttons and names the exact thing", () => {
    const all = actions(open());
    expect(all.find((b) => b.action === "models.account.setKey")).toMatchObject({ target: "openai:main" });
    for (const id of ["models.account.removeKey", "models.account.remove", "models.endpoint.remove", "models.model.remove"]) expect(all.find((b) => b.action === id)?.danger, id).toBe(true);
  });
  it("never puts a key, a header value or a storage name into a block", () => {
    const text = JSON.stringify(open({ endpointSecrets: { saved: [KEY, "codemcp.endpoint.openai.header.X-Org"], issues: [] } }));
    expect(text).toContain("X-Org");
    expect(text).not.toMatch(/sk-|Bearer|codemcp\.endpoint\./);
  });
  it("summarises each kind of work on the routing section with its own editor", () => {
    const bs = pageOf("subagent", state({ endpoints: endpoints() }), { ...freshView(), subagentTab: "routing" }).blocks;
    const work = bs.flatMap((b) => (b.t === "rows" ? b.items : [])).filter((r) => r.button?.action === "ui.editor.routing");
    expect(work.map((r) => r.button?.target)).toEqual(["light", "coding", "reasoning", "multimodal"]);
    expect(work[1]!.text).toBe("1. gpt-x · high → 2. local-7b · Auto");
  });
});

describe("targets", () => {
  const st = state({ endpoints: endpoints() });
  it.each(["anthropic/claude-sonnet-4.5", "vendor@v1+preview", `vendor/${"m".repeat(120)}`])("edits and removes the model %s", (id) => {
    const now = state({ endpoints: endpoints(withProfile({ models: [{ ...ENDPOINT.models[0]!, id }] })) });
    const own = rows(open({ endpoints: now.endpoints }), "Models of openai")[0]!.actions!;
    expect(own.map((a) => a.action)).toEqual(["models.model.edit", "models.model.remove"]);
    for (const { action, target } of own) {
      expect(decodeWebviewMessage({ type: "action", action, target })).toEqual({ type: "action", action, target });
      expect(targetArg("endpointModel", "codemcp.models.model.edit", target!, now)).toBe(`openai:${id}`);
    }
  });
  it("are accepted only while they exist", () => {
    const known = (kind: "endpoint" | "endpointAccount", id: string) => knownTarget(kind, "c", id, st);
    expect([known("endpoint", "openai"), known("endpointAccount", "openai:spare")]).toEqual([true, true]);
    expect([known("endpoint", "other"), known("endpointAccount", "openai:gone"), known("endpointAccount", "openai")]).toEqual([false, false, false]);
  });
  it("open what is there and refuse a link to something gone or built in", () => {
    expect(applyEndpointsNav("open:openai", st)).toEqual({ subagentTab: "models", endpointsView: { id: "openai" } });
    for (const bad of ["open:gone", "templates:openai", "from:model-api:list", "back", "open:../x"]) expect(applyEndpointsNav(bad, st), bad).toBeUndefined();
  });
  it("maps every models action onto its command and lets no message carry a secret", () => {
    for (const [id, spec] of Object.entries(ACTIONS)) if (id.startsWith("models.")) expect(spec).toMatchObject({ kind: "command", command: `codemcp.${id}` });
    expect(decodeWebviewMessage({ type: "action", action: "models.account.setKey", target: "openai:main", secret: "sk-x" })).toBeUndefined();
  });
});
