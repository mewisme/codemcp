// What a view draws has to be what is asked for while it is shown: a fact nothing refreshes stays unknown, or stays as it was
// when another page last fetched it. Every page, section, menu and the sidebar is drawn over a state that records what is read.
import { describe, expect, it } from "vitest";
import type { UiState } from "../src/ui/models.js";
import { ROUTES } from "../src/ui/presentation/actions.js";
import { ACTIVITY_TOPICS } from "../src/ui/presentation/activity-status.js";
import { CAP_TABS } from "../src/ui/presentation/capabilities-page.js";
import { freshView, pageOf, topicsFor, type ViewState } from "../src/ui/presentation/pages.js";
import { OP_TABS } from "../src/ui/presentation/pages-core.js";
import { PLAN_TABS } from "../src/ui/presentation/plans-page.js";
import { AUTH_TABS } from "../src/ui/presentation/oauth-page.js";
import { BROWSER_TABS } from "../src/ui/presentation/browser-page.js";
import { CONN_TABS } from "../src/ui/presentation/connections-page.js";
import { shellOf } from "../src/ui/presentation/shell.js";
import { SIDEBAR_TOPICS, sidebarModel } from "../src/ui/presentation/sidebar.js";
import { PresentationStore, TOPICS, type Topic } from "../src/ui/presentation/store.js";
import { SUBAGENT_TABS } from "../src/ui/presentation/subagent-page.js";
import { TELEGRAM_TABS } from "../src/ui/presentation/telegram-page.js";
import { rawSnapshot } from "./support/capabilities.js";
import { ENDPOINTS } from "./support/model-api.js";
import { GRANT, STATUS as OAUTH } from "./support/oauth.js";
import { summary } from "./support/plans.js";
import { DETAIL, RUN, STATUS as SUBAGENT } from "./support/subagent.js";
import * as telegram from "./support/telegram.js";
import { traceView } from "./support/trace.js";
import { info, NOW, operation, operations, policy, snap, state } from "./support/ui-state.js";

/** The topic each fetched fact belongs to, as the store files it. */
const keysOf = (topic: Topic): string[] => PresentationStore.prototype["keys"](topic);
const OWNER = new Map(TOPICS.flatMap((topic) => keysOf(topic).map((key) => [key, topic] as const)));

const GATEWAY: Record<string, unknown> = {
  "gateway.info": info(), "operations.list": { ...operations([operation()]) }, "operations.blockers": { blockers: [], canDeactivate: true }, "policy.get": policy(),
  "approvals.pending": { pending: [] }, "oauth.status": OAUTH, "oauth.grants": { grants: [GRANT], total: 1, offset: 0 }, "oauth.clients": { clients: [] },
  "subagent.status": SUBAGENT, "subagent.runs": { runs: [RUN] }, "subagent.run": DETAIL, "model.endpoint.list": ENDPOINTS, "capabilities.snapshot": rawSnapshot(),
  "telegram.status": telegram.STATUS, "telegram.pairing.pending": { requests: [telegram.REQUEST] }, "telegram.accounts.list": { accounts: [telegram.ACCOUNT] },
  "telegram.features.get": telegram.FEATURES, "telegram.notifications.get": telegram.NOTIFICATIONS, "telegram.activity.list": telegram.ACTIVITY,
  "profiles.list": { profiles: [] }, "browser.sessions": { sessions: [] },
};
/** Everything answered: rows look up more facts than an empty page does. */
async function filled(): Promise<UiState> {
  const store = new PresentationStore({
    snapshot: () => snap(), identity: () => "w1", approvals: () => ({ pending: [], history: [] }), features: () => state().features,
    gateway: async (method) => { if (!(method in GATEWAY)) throw new Error(`no answer to ${method}`); return GATEWAY[method] as Record<string, unknown>; },
    host: async () => ({}), trace: () => traceView(), now: () => NOW, setTimeout: () => undefined, clearTimeout: () => undefined, log: () => undefined,
  });
  store.setRunSelected(RUN.runId);
  await store.fetch(TOPICS);
  return { ...state(), ...store.state(), plans: [summary({ status: "in_review" })], work: { reviews: [], experiments: [] }, changes: undefined, capabilities: undefined, runtimes: undefined, logs: undefined, memory: [] };
}
const STATES = [state(), await filled()];

/** The topics whose facts `draw` reads and `watched` does not refresh. */
function gaps(draw: (st: UiState) => unknown, watched: readonly Topic[]): Topic[] {
  const read = new Set<Topic>();
  for (const st of STATES) {
    draw(new Proxy(st, {
      get: (target, key) => { const topic = OWNER.get(String(key)); if (topic) read.add(topic); return Reflect.get(target, key) as unknown; },
    }));
  }
  return [...read].filter((topic) => !watched.includes(topic));
}

const VIEWS: Partial<ViewState>[] = [
  {},
  ...CAP_TABS.map((capTab) => ({ capTab })),
  ...PLAN_TABS.map((planTab) => ({ planTab, selectedPlan: "plan-1" })),
  ...AUTH_TABS.map((authTab) => ({ authTab })),
  ...BROWSER_TABS.map((browserTab) => ({ browserTab })),
  ...CONN_TABS.map((connTab) => ({ connTab })),
  ...TELEGRAM_TABS.map((telegramTab) => ({ telegramTab })),
  ...SUBAGENT_TABS.map((subagentTab) => ({ subagentTab })),
  { subagentTab: "runs", selectedRun: RUN.runId },
  ...OP_TABS.map((opTab) => ({ opTab })),
];

describe("every fact a view draws is refreshed while the view is shown", () => {
  it("is checked over a state whose rows look other facts up", () => {
    const full = STATES[1]!;
    expect(full.telegramActivity?.entries.length).toBeGreaterThan(0);
    for (const key of ["telegram", "telegramAccounts", "subagent", "subagentRun", "endpoints", "oauth", "oauthGrants", "operations", "policy", "capSnapshot", "browserHub"] as const) expect(full[key], key).toBeDefined();
  });
  it("on every page and section", () => {
    const found: string[] = [];
    for (const route of ROUTES) {
      for (const over of VIEWS) {
        const view = { ...freshView(), ...over };
        // A details tab polls its own topics only; every other page also keeps the header's.
        const watched = [...topicsFor(route, view), ...(route === "tools.call" ? [] : ACTIVITY_TOPICS)];
        const missing = gaps((st) => pageOf(route, st, view), watched);
        if (missing.length > 0) found.push(`${route} ${JSON.stringify(over)}: ${missing.join(", ")}`);
      }
    }
    expect(found).toEqual([]);
  });

  it("in the header and the menus, on every page", () => {
    for (const route of ROUTES) expect(gaps((st) => shellOf(st, route), ACTIVITY_TOPICS), route).toEqual([]);
  });

  it("in the sidebar", () => {
    expect(gaps(sidebarModel, SIDEBAR_TOPICS)).toEqual([]);
  });
});
