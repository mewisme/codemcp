import { describe, expect, it } from "vitest";
import { t } from "../src/i18n.js";
import { callerKey, parseSnapshot } from "../src/ui/capabilities-model.js";
import { CapabilityFlows, type CapabilityFlowDeps } from "../src/ui/capability-flows.js";
import type { UiState } from "../src/ui/models.js";
import type { Block, Row } from "../src/ui/presentation/blocks.js";
import { freshView, pageOf, type ViewState } from "../src/ui/presentation/pages.js";
import { applyUi } from "../src/ui/presentation/targets.js";
import { rawDefinition, rawServer, rawSnapshot } from "./support/capabilities.js";
import { state } from "./support/ui-state.js";

const st = (over: Record<string, unknown> = {}, extra: Partial<UiState> = {}) => state({ capSnapshot: parseSnapshot(rawSnapshot(over))!, ...extra });
const flat = (bs: Block[]): Block[] => bs.flatMap((b) => (b.t === "split" ? [b, ...flat(b.primary), ...flat(b.detail)] : [b]));
const blocks = (s: UiState, v: Partial<ViewState>) => flat(pageOf("capabilities", s, { ...freshView(), ...v }).blocks);
const rows = (bs: Block[]): Row[] => bs.flatMap((b) => (b.t === "rows" ? b.items : []));
const fact = (bs: Block[], key: string): string | undefined => bs.flatMap((b) => (b.t === "facts" ? b.items : [])).find((f) => f.k === key)?.v;

describe("the same definition name in two roots", () => {
  const servers = [
    rawServer({ trust: "untrusted" }),
    rawServer({ alias: "docs-r1", root: 1, trust: "untrusted", source: { scope: "project", root: 1, path: ".agents/mcp.json", pointer: "/servers/docs" } }),
  ];
  const definitions = [rawDefinition({ root: 0 }), rawDefinition({ root: 1, source: { scope: "project", root: 1, path: ".agents/tools/greet.json", pointer: "" } })];
  const facts = { capSecrets: { saved: [], issues: [], roots: [{ index: 0, name: "web" }, { index: 1, name: "api" }] } };

  it("sends each attention row to its own entity and names the folder", () => {
    const s = st({ servers, definitions }, facts);
    const attention = rows(blocks(s, { capTab: "overview" })).filter((r) => r.id.startsWith("attention."));
    expect(attention.map((r) => r.go?.target)).toEqual(["docs", "docs-r1", "tool:greet:0", "tool:greet:1"]);
    expect(attention[1]!.text).toContain("api");
    expect(attention[3]!.text).toContain("api");

    const go = attention[3]!.go!;
    expect(go.action).toBe("ui.capabilities.definition");
    const next = applyUi("capabilities-definition", go.target!, s, freshView())!;
    expect(next).toMatchObject({ capTab: "profiles", capSelected: "tool:greet:1" });
    const selected = rows(blocks(s, next)).filter((r) => r.selected);
    expect(selected.map((r) => r.id)).toEqual(["def.tool:greet:1"]);
  });
});

describe("what a tool snapshot can say", () => {
  const effective = (s: UiState) => fact(blocks(s, { capTab: "servers" }), t("capabilities.fact.effective"));

  it("never counts zero while the list is missing or incomplete", () => {
    expect(effective(st())).toBe(t("capabilities.effective.not_loaded"));
    expect(effective(st({}, { capTools: { tools: [], partial: true } }))).toBe(t("capabilities.effective.incomplete"));
  });

  it("says none only for a complete list of a connected server", () => {
    expect(effective(st({}, { capTools: { tools: [], partial: false } }))).toBe(t("capabilities.effective.none"));
    expect(effective(st({ servers: [rawServer({ health: "stopped", counts: { tools: 0, resources: 0, prompts: 0 } })] }, { capTools: { tools: [], partial: false } }))).toBe(t("capabilities.effective.not_connected"));
  });
});

describe("the profile of one caller", () => {
  const run = async (target: string, pick: (items: { label: string; value?: unknown }[]) => unknown, later?: Record<string, unknown>) => {
    const requests: { method: string; payload: Record<string, unknown> }[] = [];
    const asked: string[] = [];
    let reads = 0;
    const profile = { available: ["review"], active: "review", principals: ["ide-a"], byPrincipal: { "ide-a": "review" } };
    const flows = new CapabilityFlows({
      ui: {
        choose: async (_t: string, _p: string, items: { label: string; value?: unknown }[]) => pick(items) as never,
        confirm: async (_title: string, detail: string) => { asked.push(detail); return true; },
        input: async () => undefined,
        info: () => undefined,
        warn: () => undefined,
      },
      request: async (method: string, payload: Record<string, unknown>) => { requests.push({ method, payload }); return {}; },
      sync: async () => undefined,
      snapshot: async () => parseSnapshot(rawSnapshot({ profile: reads++ > 0 && later ? later : profile }))!,
      changed: () => undefined,
      log: () => undefined,
    } as unknown as CapabilityFlowDeps);
    await flows.selectProfile(target);
    return { requests: requests.filter((r) => r.method === "capabilities.profile.set"), asked };
  };
  const first = (items: { value?: unknown }[]) => items[0]!.value;

  it("inherits by clearing only that caller's choice, after saying what then applies", async () => {
    const { requests, asked } = await run(callerKey("ide-a"), first);
    expect(requests).toEqual([{ method: "capabilities.profile.set", payload: { name: null, principal: "ide-a" } }]);
    expect(asked[0]).toContain("review");
  });

  it("clears the workspace default without naming a caller", async () => {
    const { requests } = await run("default", first);
    expect(requests).toEqual([{ method: "capabilities.profile.set", payload: { name: null } }]);
  });

  it("changes nothing when the gateway no longer knows the caller after the question", async () => {
    const { requests } = await run(callerKey("ide-a"), first, { available: ["review"], principals: [], byPrincipal: {} });
    expect(requests).toEqual([]);
  });
});

describe("a launched command on the page", () => {
  it("lists one argument per line, with secrets masked and hidden characters shown", () => {
    const argv = ["npx", "--api-key", "sk-abcdefghijklmnopqrstuvwxyz", "two words", "a\u202eb"];
    const review = { argv, env: [], auth: { type: "none" }, toolCategories: {}, cwd: null, runOn: "workspace", timeoutMs: null, tools: { include: [], exclude: [] } };
    const shown = blocks(st({ servers: [rawServer({ transport: "stdio", review })] }), { capTab: "servers" });
    expect([0, 1, 2, 3, 4].map((index) => fact(shown, t("capabilities.fact.argument", { index })))).toEqual(["npx", "--api-key", "•••", '"two words"', "a⟦U+202E⟧b"]);
  });
});
