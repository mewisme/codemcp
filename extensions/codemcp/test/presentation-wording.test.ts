import { afterEach, describe, expect, it } from "vitest";
import { resetL10n, setLanguage, t } from "../src/i18n.js";
import type { UiState } from "../src/ui/models.js";
import { parseOAuthStatus } from "../src/ui/oauth.js";
import type { Route } from "../src/ui/presentation/actions.js";
import { agoBare } from "../src/ui/presentation/copy.js";
import { freshView, pageOf, type ViewState } from "../src/ui/presentation/pages.js";
import { PresentationStore } from "../src/ui/presentation/store.js";
import { STATUS } from "./support/oauth.js";
import { NOW, snap, state } from "./support/ui-state.js";

afterEach(() => { resetL10n(); });

const text = (route: Route, st: UiState, view: Partial<ViewState> = {}): string => JSON.stringify(pageOf(route, st, { ...freshView(), ...view }).blocks);

describe("a length of time under a minute", () => {
  const messages = (): string[] => {
    const ago = agoBare(5000);
    return [
      t("presentation.endpoints_page.synced_ago", { ago }), t("presentation.endpoints_page.synced_ago_with_models", { ago, count: 2 }),
      t("presentation.browser_page.created_ago", { ago }), t("presentation.browser_page.last_used_ago", { ago }),
      t("presentation.model_api_page.cooling_down_for", { time: ago }), t("presentation.runtimes_page.age_age", { age: ago }),
      t("presentation.runtimes_page.idle_idle", { idle: ago }), t("presentation.plans_page.in_value", { value: ago }),
    ];
  };
  it("fits every sentence that takes a length, in both languages", () => {
    for (const m of messages()) expect(m).toContain("under 1 min");
    setLanguage("vi");
    for (const m of messages()) {
      expect(m).toContain("dưới 1 phút");
      expect(m).not.toContain("vừa xong");
    }
  });
});

describe("the Vietnamese pages", () => {
  it("word the evidence of an edit", () => {
    setLanguage("vi");
    const edit = (id: string, evidence: string) => ({ id, caller: "alice", tool: "edit_file", at: NOW, state: "applied", evidence, files: [] });
    const changes = text("tools.changes", state({ changes: { records: 2, trackedFiles: 0, trackedLines: 0, recent: [edit("a", "verified"), edit("b", "observed")], drafts: [], roots: [] } as never }));
    expect(changes).toContain("Chỉnh sửa đã xác minh");
    expect(changes).not.toMatch(/Verified edit|Not confirmed/);
  });
  it("word every approval decision", () => {
    setLanguage("vi");
    const results = ["allowOnce", "allowSession", "deny", "expired", "refused"] as const;
    const decided = text("tools.activity", state({ approvals: { pending: [], history: results.map((result) => ({ atUnixMs: NOW, tool: "t", category: "c", principal: "p", result })) } }));
    for (const result of results) expect(decided, result).not.toContain(`"label":"${result}"`);
    expect(decided).toContain("Đã từ chối");
  });
  it("word where a skill with problems lives", () => {
    setLanguage("vi");
    const skills = text("tools.skills", state({ skills: { list: [], problems: [{ location: "~/a", reason: "x" }, { location: "b", reason: "x" }] } }));
    expect(skills).toContain("Cá nhân · x");
    expect(skills).toContain("Dự án · x");
  });
  it("word the state of OAuth in its diagnostics", () => {
    setLanguage("vi");
    for (const s of ["ready", "starting", "unreachable", "awaiting_approval", "error"] as const) {
      const page = text("authentication", state({ oauth: parseOAuthStatus({ ...STATUS, state: s })! }), { authTab: "diagnostics" });
      expect(page, s).not.toContain(`"v":"${s}"`);
    }
  });
  it("word the state of the OpenAI tunnel", () => {
    setLanguage("vi");
    for (const s of ["connected", "reconnecting", "authFailed", "stopped"] as const) {
      const openai = text("connections", state({ snapshot: snap({ openai: { enabled: true, hasCredential: true, tunnelId: "t", state: s } }) }), { connTab: "openai" });
      expect(openai, s).not.toContain(`"v":"${s}"`);
    }
  });
  it("say in Vietnamese that an answer could not be read", async () => {
    setLanguage("vi");
    const store = new PresentationStore({
      snapshot: () => snap(), gateway: async () => ({}), host: async () => ({}), identity: () => "w1", approvals: () => ({ pending: [], history: [] }), features: () => state().features,
      now: () => NOW, setTimeout: () => undefined, clearTimeout: () => undefined, log: () => undefined,
    });
    await store.fetch(["oauth", "plans"]);
    expect(store.state().oauthError).toContain("không đọc được");
    expect(store.state().plansError).toContain("không đọc được");
  });
});
