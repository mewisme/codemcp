import { describe, expect, it, vi } from "vitest";
import { ACTIONS, isActionId, ROUTES, type Button } from "../src/ui/presentation/actions.js";
import type { Block } from "../src/ui/presentation/blocks.js";
import { freshView, pageOf, topicsFor } from "../src/ui/presentation/pages.js";
import { shellOf } from "../src/ui/presentation/shell.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { PresentationStore, TELEGRAM_TOPICS, TOPICS, type StoreDeps } from "../src/ui/presentation/store.js";
import { activityTypeFor, telegramTopics, TELEGRAM_TABS } from "../src/ui/presentation/telegram-page.js";
import { applyUi, knownTarget } from "../src/ui/presentation/targets.js";
import type { UiState } from "../src/ui/models.js";
import { parseAccounts, parseActivity, parseFeatures, parseNotifications, parsePairingView, parsePending, parseStatus, TelegramClient, type PairingView } from "../src/ui/telegram.js";
import { localToUtcMin, POLLING_ERRORS, utcToLocalMin } from "../src/ui/telegram.js";
import { setQuietHours, parseQuietHours, revokeAccount, setRole, toggleCapability, toggleFeature, generateCode, openTelegram, type TelegramFlowDeps, type TelegramFlowUi } from "../src/ui/telegram-flow.js";
import { NOW, snap, state } from "./support/ui-state.js";
import { ACCOUNT, ACTIVITY, BOT_TOKEN, CODE, FEATURES, IDENTITY, NOTIFICATIONS, PAIRING, REQUEST, STATUS, gatewayDouble } from "./support/telegram.js";

const full = (over: Partial<UiState> = {}): UiState => state({
  telegram: parseStatus(STATUS)!, telegramPending: parsePending({ requests: [{ ...REQUEST, expiresAtMs: NOW + 120_000 }] })!, telegramAccounts: parseAccounts({ accounts: [ACCOUNT] })!, telegramFeatures: parseFeatures(FEATURES)!,
  telegramNotifications: parseNotifications(NOTIFICATIONS)!, telegramActivity: parseActivity(ACTIVITY)!, ...over,
});
const live = (): PairingView => parsePairingView({ ...PAIRING, expiresAtMs: NOW + 200_000 })!;

function buttonsIn(blocks: Block[]): Button[] {
  return blocks.flatMap((b): Button[] => {
    switch (b.t) {
      case "buttons": return b.items;
      case "filters": return b.actions ?? [];
      case "pairing": return [b.open, b.cancel];
      case "banner": return b.actions ?? [];
      case "list": return [...b.items.flatMap((i) => [...(i.actions ?? []), ...(i.select ? [i.select] : [])]), ...(b.empty?.actions ?? [])];
      case "grid": return b.rows.flatMap((r) => [...(r.actions ?? []), ...(r.select ? [r.select] : [])]);
      case "disclosure": return buttonsIn(b.blocks);
      case "rows": return b.items.flatMap((r) => [...(r.button ? [r.button] : []), ...(r.go ? [r.go] : []), ...(r.toggle ? [r.toggle] : []), ...(r.body ? buttonsIn(r.body) : [])]);
      case "card": return [...(b.button ? [b.button] : []), ...(b.buttons ?? []), ...(b.link ? [b.link] : [])];
      case "split": return [...buttonsIn(b.primary), ...buttonsIn(b.detail)];
      default: return [];
    }
  });
}
const page = (st: UiState, tab: (typeof TELEGRAM_TABS)[number], eph: { pairing?: PairingView } = {}, activityType = "all") => pageOf("telegram", st, { ...freshView(), telegramTab: tab, telegramActivityType: activityType }, new Map(), eph);

describe("the Telegram route", () => {
  it("is one Integrations destination with six sections, each asking only for the topics it shows", () => {
    expect(ROUTES).toContain("telegram");
    const nav = shellOf(state(), "telegram").nav.find((g) => g.label === "Integrations")!.items.find((n) => n.route === "telegram")!;
    expect(nav.active).toBe(true);
    expect(TELEGRAM_TABS).toEqual(["overview", "pairing", "accounts", "features", "notifications", "activity"]);
    expect(topicsFor("telegram", { telegramTab: "pairing" })).toEqual(["telegram"]);
    expect(topicsFor("telegram", { telegramTab: "activity" })).toEqual(["telegram", "telegramActivity", "telegramAccounts"]);
    for (const tab of TELEGRAM_TABS) for (const t of telegramTopics(tab)) expect(TELEGRAM_TOPICS).toContain(t);
    // Nothing the pairing code travels in is a topic: it is never fetched into the shared state.
    // "tokens" is the bearer-token list: ids and lifecycle only, never a secret (tokens-flow tests).
    expect(TOPICS.filter((topic) => topic !== "tokens").join(",")).not.toMatch(/pairing|code|credential|token/i);
  });

  it("builds every section in a healthy, an empty and an unattached state without throwing, JSON-safe", () => {
    const healthy = full();
    const empty = state();
    const down = state({ snapshot: snap({ link: { state: "failed", reason: "gone" } }), telegramError: "down" });
    for (const tab of TELEGRAM_TABS) for (const st of [healthy, empty, down]) {
      const p = page(st, tab, tab === "pairing" ? { pairing: live() } : {});
      expect(p.blocks.length, `${tab} says something besides its tabs`).toBeGreaterThan(1);
      expect(JSON.parse(JSON.stringify(p))).toEqual(p);
    }
    expect(JSON.stringify(page(down, "overview"))).toContain("The gateway is not attached");
  });
});

describe("what the page says", () => {
  it("never calls a saved token connected: the state comes from the gateway", () => {
    const needs = JSON.stringify(page(full({ telegram: parseStatus({ ...STATUS, state: "needs_token", hasCredential: false, bot: null })! }), "overview"));
    expect(needs).toContain("Token needed");
    expect(needs).not.toContain('"Telegram: Connected"');
    const authFailed = JSON.stringify(page(full({ telegram: parseStatus({ ...STATUS, state: "auth_failed", polling: { lastErrorCode: "unauthorized" } })! }), "overview"));
    expect(authFailed).toContain("Auth failed");
    expect(authFailed).toContain("rejected the bot token");
  });

  it("explains every error of a lost connection in words", () => {
    const shown = POLLING_ERRORS.map((code) => JSON.stringify(page(full({ telegram: parseStatus({ ...STATUS, state: "reconnecting", polling: { lastErrorCode: code } })! }), "overview")));
    expect(shown[POLLING_ERRORS.indexOf("forbidden")]).toContain("a proxy on the way to it, refused");
    for (const [i, code] of POLLING_ERRORS.entries()) if (code.includes("_")) expect(shown[i], code).not.toContain(code);
    expect(JSON.stringify(page(full({ telegram: parseStatus({ ...STATUS, state: "reconnecting", polling: { lastErrorCode: "mystery" } })! }), "overview"))).toContain("does not know");
  });

  it("says why the private storage cannot be used and what to do", () => {
    const at = (storageReason: string) => JSON.stringify(page(full({ telegram: parseStatus({ ...STATUS, state: "unavailable", enabled: false, hasCredential: false, bot: null, storage: "unavailable", storageReason })! }), "overview"));
    expect(at("corrupt")).toContain("telegram.db is damaged");
    expect(at("newer_version")).toContain("Update CodeMCP");
    expect(at("io")).toContain("tries again by itself");
  });

  it("sets up in order: one primary for the next step, no disabled buttons, removal only once a token exists", () => {
    const at = (over: Record<string, unknown>) => buttonsIn(page(full({ telegram: parseStatus({ ...STATUS, ...over })! }), "overview").blocks);
    for (const [over, next] of [
      [{ state: "disabled", enabled: false, hasCredential: false, bot: null }, "telegram.configureToken"],
      [{ state: "disabled", enabled: false, hasCredential: true, bot: null }, "telegram.test"],
      [{ state: "disabled", enabled: false, hasCredential: true }, "telegram.enable"],
    ] as const) {
      const buttons = at(over);
      expect(buttons.filter((b) => b.primary).map((b) => b.action)).toEqual([next]);
      expect(buttons.some((b) => b.disabledReason !== undefined)).toBe(false);
      expect(buttons.some((b) => b.action === "telegram.removeToken")).toBe(over.hasCredential);
    }
  });

  it("offers an explicit Remove webhook action only when a webhook is set", () => {
    const some = buttonsIn(page(full({ telegram: parseStatus({ ...STATUS, webhookActive: true })! }), "overview").blocks).map((b) => b.action);
    expect(some).toContain("telegram.removeWebhook");
    expect(buttonsIn(page(full(), "overview").blocks).map((b) => b.action)).not.toContain("telegram.removeWebhook");
  });

  it("offers the bot token only as a button that opens the masked dialog: no form on the page, never a token", () => {
    const shown = page(full(), "overview");
    expect(buttonsIn(shown.blocks).map((b) => b.action)).toContain("telegram.configureToken");
    const json = JSON.stringify(shown);
    expect(json).not.toContain('"t":"form"');
    expect(json).not.toContain(BOT_TOKEN);
    expect(json).not.toContain("TEST_fake_token_value");
  });

  it("the pairing code and its picture exist only in the page given them, never in the shared state", () => {
    const st = full();
    expect(JSON.stringify(st)).not.toContain(CODE);
    const without = page(st, "pairing");
    expect(JSON.stringify(without)).not.toContain(CODE);
    expect(without.blocks.some((b) => b.t === "pairing")).toBe(false);
    expect(buttonsIn(without.blocks).map((b) => b.action)).toContain("telegram.pairing.generate");
    const withCode = page(st, "pairing", { pairing: live() });
    const json = JSON.stringify(withCode);
    expect(json).toContain(CODE);
    const card = withCode.blocks.find((b) => b.t === "pairing");
    expect(card).toMatchObject({ expiresAtMs: NOW + 200_000, codeLabel: "Pairing code", linkLabel: "Pairing link" });
    expect(card?.t === "pairing" && card.qr).toBeTruthy();
    expect(buttonsIn(withCode.blocks).map((b) => b.action)).toEqual(expect.arrayContaining(["telegram.pairing.openTelegram", "telegram.pairing.regenerate", "telegram.pairing.cancel", "telegram.review"]));
    expect(json).toContain("authorizes nothing by itself");
    expect(json).toContain("press Start");
  });

  it("lists pending requests with Review, and keeps names as inert text", () => {
    const evil = `<img src=x onerror=alert(1)>\u202E${"A".repeat(300)}`;
    const st = full({ telegramPending: parsePending({ requests: [{ ...REQUEST, expiresAtMs: NOW + 1000, identity: { ...IDENTITY, firstName: evil.slice(0, 128) } }] })!, telegramAccounts: parseAccounts({ accounts: [{ ...ACCOUNT, firstName: evil.slice(0, 128) }] })! });
    for (const tab of ["pairing", "accounts"] as const) {
      const json = JSON.stringify(page(st, tab));
      expect(json).not.toContain("\u202E");
      for (const m of json.matchAll(/"(?:title|text|subtitle)":"([^"]*)"/g)) expect((m[1] ?? "").length, m[1]).toBeLessThanOrEqual(400);
    }
    const items = (page(st, "pairing").blocks.find((b) => b.t === "list" && b.items.length > 0) as Extract<Block, { t: "list" }>).items;
    expect(items[0]?.actions?.[0]).toMatchObject({ action: "telegram.review", target: "req-1" });
  });

  it("accounts: roles, enable/disable, revoke, per-capability switches, and the one-account-many-devices note; no block-user", () => {
    const p = page(full(), "accounts");
    const json = JSON.stringify(p);
    expect(json).toContain("same account on every device");
    expect(json).not.toMatch(/block user|ban/i);
    const actions = buttonsIn(p.blocks);
    expect(actions.filter((b) => b.action === "telegram.account.setRole").map((b) => b.target)).toEqual(["7000002:owner", "7000002:operator", "7000002:viewer"]);
    expect(actions.map((b) => b.action)).toEqual(expect.arrayContaining(["telegram.account.toggleEnabled", "telegram.account.revoke", "telegram.account.toggleCapability"]));
    // Unsupported capabilities are listed with the reason and carry no switch.
    expect(actions.filter((b) => b.action === "telegram.account.toggleCapability").map((b) => b.target)).not.toContain("7000002:tools.execute");
    expect(json).toContain("Remote tool execution needs a full-subject review that a chat message cannot show.");
  });

  it("features: groups, risks, unsupported ones without a switch, no group-chat toggle", () => {
    const p = page(full(), "features");
    const json = JSON.stringify(p);
    const toggles = buttonsIn(p.blocks).filter((b) => b.action === "telegram.feature.toggle").map((b) => b.target);
    expect(toggles).toEqual(["telegram.help", "monitoring.status", "approvals.list", "operations.stop"]);
    expect(toggles).not.toContain("tools.execute");
    expect(json).toContain("Private chats with your bot only");
    expect(json).toContain("there is no switch for them");
    expect(buttonsIn(p.blocks).some((b) => /group/i.test(`${b.label} ${b.target ?? ""}`))).toBe(false);
    expect(json).toContain("Sensitive");
    expect(json).toContain("Acts on this machine");
  });

  it("notifications: per account level, mode and quiet hours; unsupported sources unavailable; queue health shown", () => {
    const p = page(full(), "notifications");
    const json = JSON.stringify(p);
    const actions = buttonsIn(p.blocks);
    expect(actions.filter((b) => b.action === "telegram.notify.setLevel").map((b) => b.target)).toEqual(["7000002:minimal", "7000002:standard", "7000002:detailed"]);
    expect(actions.filter((b) => b.action === "telegram.notify.setMode").map((b) => b.target)).toEqual(["7000002:immediate", "7000002:batched", "7000002:muted"]);
    expect(actions.map((b) => b.action)).toContain("telegram.notify.quietHours");
    expect(actions.filter((b) => b.action === "telegram.notify.toggleEvent").map((b) => b.target)).toEqual(["7000002:approval.pending", "7000002:security.notice"]);
    expect(json).toContain("No source yet.");
    expect(json).toContain("4 accepted by Telegram");
  });

  it("activity: separates 'accepted by the Telegram API' from delivery and never claims delivered or read", () => {
    const p = page(full(), "activity");
    const json = JSON.stringify(p);
    expect(json).toContain("Accepted by the Telegram API");
    const list = p.blocks.find((b) => b.t === "rows") as Extract<Block, { t: "rows" }>;
    for (const r of list.items) expect(r.status?.label).not.toMatch(/deliver|read/i);
    expect(buttonsIn(p.blocks).map((b) => b.target)).toContain("older");
    // The type filter only offers the types on the page and narrows the list.
    const filtered = page(full(), "activity", {}, "notification").blocks.find((b) => b.t === "rows") as Extract<Block, { t: "rows" }>;
    expect(filtered.items).toHaveLength(1);
  });
});

describe("what a page may ask for", () => {
  const st = full();
  const msg = (action: string, target?: string): unknown => decodeWebviewMessage({ type: "action", action, ...(target !== undefined ? { target } : {}) });

  it("decodes the Telegram actions in their exact shape and nothing a page invents", () => {
    expect(msg("telegram.account.toggleCapability", "7000002:monitoring.status")).toEqual({ type: "action", action: "telegram.account.toggleCapability", target: "7000002:monitoring.status" });
    expect(msg("telegram.pairing.generate")).toEqual({ type: "action", action: "telegram.pairing.generate" });
    for (const a of ["telegram.setCredential", "telegram.pairing.decide", "telegram.accounts.revoke", "telegram.features.set", "telegram.pairing.current"]) expect(isActionId(a), a).toBe(false);
    expect(msg("telegram.setCredential", "x")).toBeUndefined();
    expect(msg("telegram.account.toggleCapability")).toBeUndefined(); // needs its target
    expect(msg("telegram.review")).toBeUndefined();
    expect(msg("telegram.account.revoke", "7000002; drop")).toBeUndefined();
    expect(decodeWebviewMessage({ type: "action", action: "telegram.feature.toggle", target: "x".repeat(81) })).toBeUndefined();
    expect(decodeWebviewMessage({ type: "action", action: "telegram.test", method: "telegram.setCredential" })).toBeUndefined();
    expect(decodeWebviewMessage({ type: "navigate", route: "telegram" })).toEqual({ type: "navigate", route: "telegram" });
    for (const [id, spec] of Object.entries(ACTIONS)) if (id.startsWith("telegram.")) expect(spec).toMatchObject({ kind: "command", command: expect.stringMatching(/^codemcp\.telegram\./) });
  });

  it("every target a button carries names something the gateway listed", () => {
    for (const tab of TELEGRAM_TABS) {
      for (const b of buttonsIn(page(st, tab, tab === "pairing" ? { pairing: live() } : {}).blocks)) {
        if (b.action === undefined) continue;
        const spec = ACTIONS[b.action];
        if (spec.kind === "command" && "target" in spec) {
          expect(b.target, `${tab}: ${b.label}`).toBeTruthy();
          expect(knownTarget(spec.target, spec.command, b.target as string, st), `${tab}: ${b.action} ${b.target}`).toBe(true);
        }
      }
    }
  });

  it("refuses accounts, capabilities, roles, levels and requests that are not in the facts", () => {
    const k = (kind: Parameters<typeof knownTarget>[0], t: string): boolean => knownTarget(kind, "x", t, st);
    expect(k("tgAccount", "7000002")).toBe(true);
    expect(k("tgAccount", "7000003")).toBe(false);
    expect(k("tgAccount", "7000002 ")).toBe(false);
    expect(k("tgAccountRole", "7000002:operator")).toBe(true);
    expect(k("tgAccountRole", "7000002:root")).toBe(false);
    expect(k("tgAccountRole", "7000003:viewer")).toBe(false);
    expect(k("tgAccountRole", "operator")).toBe(false);
    expect(k("tgAccountCap", "7000002:monitoring.status")).toBe(true);
    expect(k("tgAccountCap", "7000002:tools.execute")).toBe(false); // unsupported
    expect(k("tgAccountCap", "7000002:tools.root")).toBe(false); // not in the features payload
    expect(k("tgAccountCap", "7000002:../x")).toBe(false);
    expect(k("tgFeature", "operations.stop")).toBe(true);
    expect(k("tgFeature", "tools.execute")).toBe(false);
    expect(k("tgFeature", "made.up")).toBe(false);
    expect(k("tgNotifyEvent", "7000002:approval.pending")).toBe(true);
    expect(k("tgNotifyEvent", "7000002:agent.task")).toBe(false); // unsupported source
    expect(k("tgNotifyLevel", "7000002:detailed")).toBe(true);
    expect(k("tgNotifyLevel", "7000002:loud")).toBe(false);
    expect(k("tgNotifyMode", "7000002:muted")).toBe(true);
    expect(k("tgRequest", "req-1")).toBe(true);
    expect(k("tgRequest", "req-2")).toBe(false);
    expect(knownTarget("tgRequest", "x", "req-1", full({ telegramPending: parsePending({ requests: [{ ...REQUEST, state: "denied" }] })! }))).toBe(false); // no longer waiting
    expect(knownTarget("tgFeature", "x", "operations.stop", state())).toBe(false); // nothing fetched
  });

  it("in-page actions: the section, the type filter and paging accept only what exists", () => {
    const v = freshView();
    expect(applyUi("telegram-tab", "pairing", st, v)?.telegramTab).toBe("pairing");
    expect(applyUi("telegram-tab", "admin", st, v)).toBeUndefined();
    expect(applyUi("telegram-activity-filter", "notification", st, v)?.telegramActivityType).toBe("notification");
    expect(applyUi("telegram-activity-filter", "made.up", st, v)).toBeUndefined();
    expect(applyUi("telegram-activity-page", "older", st, v)).toBe(v);
    expect(applyUi("telegram-activity-page", "newest", st, v)).toBeUndefined(); // already the newest page
    expect(applyUi("telegram-activity-page", "older", full({ telegramActivity: { ...parseActivity({ entries: [] })!, before: 5 } }), v)).toBeUndefined();
    expect(activityTypeFor(st, "all")).toBe("all");
  });
});

describe("the store keeps Telegram facts out of the shared state", () => {
  function storeRig(over: { gateway?: StoreDeps["gateway"] } = {}) {
    let link = snap();
    const answers: Record<string, unknown> = {
      "telegram.status": STATUS, "telegram.pairing.pending": { requests: [REQUEST] }, "telegram.accounts.list": { accounts: [ACCOUNT] }, "telegram.features.get": FEATURES, "telegram.notifications.get": NOTIFICATIONS, "telegram.activity.list": ACTIVITY,
      // If the store ever asked for it, the live code would land in the snapshot.
      "telegram.pairing.current": { pairing: PAIRING },
    };
    const g = gatewayDouble(answers);
    const store = new PresentationStore({
      snapshot: () => link, gateway: over.gateway ?? g.request, host: async () => ({}), identity: () => "w1", approvals: () => ({ pending: [], history: [] }),
      features: () => ({ remoteName: undefined, appName: "x", uiKind: "desktop", trusted: true, api: {} }), now: () => NOW,
      setTimeout: () => 1, clearTimeout: () => undefined, log: () => undefined,
    });
    return { store, g, setLink: (s: typeof link) => { link = s; } };
  }

  it("fetches every Telegram topic over the typed client and holds no code, token or decision token", async () => {
    const r = storeRig();
    r.store.noteSnapshot();
    await r.store.fetch(TELEGRAM_TOPICS);
    const s = r.store.state();
    expect(s.telegram?.state).toBe("connected");
    expect(s.telegramPending).toHaveLength(1);
    expect(s.telegramAccounts?.[0]?.userId).toBe("7000002");
    expect(s.telegramFeatures?.features).toHaveLength(5);
    expect(s.telegramNotifications?.enabled).toBe(true);
    expect(s.telegramActivity?.entries).toHaveLength(2);
    expect(r.g.calls.map((c) => c.method)).not.toContain("telegram.pairing.current");
    const json = JSON.stringify(s);
    for (const secret of [CODE, "qrSvg", "<svg", "decisionToken", BOT_TOKEN]) expect(json, secret).not.toContain(secret);
  });

  it("asks for pending requests only when the gateway counted some, and pages activity by cursor", async () => {
    const r = storeRig();
    r.store.noteSnapshot();
    await r.store.fetch(["telegram"]);
    expect(r.g.calls.map((c) => c.method)).toEqual(["telegram.status", "telegram.pairing.pending"]);
    r.store.setTelegramBefore(9_800_000);
    await r.store.fetch(["telegramActivity"]);
    expect(r.g.calls.at(-1)).toEqual({ method: "telegram.activity.list", payload: { limit: 25, before: 9_800_000 } });
    expect(r.store.state().telegramActivity?.before).toBe(9_800_000);
  });

  it("drops everything on a gateway change, and an unreadable answer is an error, not data", async () => {
    const r = storeRig();
    r.store.noteSnapshot();
    await r.store.fetch(TELEGRAM_TOPICS);
    expect(r.store.state().telegram).toBeDefined();
    r.setLink(snap({ link: { state: "failed", reason: "gone" } }));
    r.store.noteSnapshot();
    const s = r.store.state();
    expect([s.telegram, s.telegramPending, s.telegramAccounts, s.telegramFeatures, s.telegramNotifications, s.telegramActivity]).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);

    const bad = storeRig({ gateway: async (m) => (m === "telegram.status" ? { ...STATUS, state: "weird" } : {}) });
    bad.store.noteSnapshot();
    await bad.store.fetch(["telegram"]);
    expect(bad.store.state().telegram).toBeUndefined();
    expect(bad.store.state().telegramError).toContain("could not read");
  });

  it("fetches nothing while nothing shows Telegram", async () => {
    const r = storeRig();
    r.store.noteSnapshot();
    expect(r.g.calls).toHaveLength(0);
    r.store.watch(["policy"]);
    expect(r.g.calls.filter((c) => c.method.startsWith("telegram."))).toEqual([]);
  });
});

describe("the owner's flows", () => {
  function flowRig(over: { st?: UiState; confirm?: boolean; answers?: Record<string, unknown> } = {}) {
    const st = over.st ?? full();
    const g = gatewayDouble({
      "telegram.accounts.update": { ...ACCOUNT, capabilities: { ...ACCOUNT.capabilities, "approvals.list": true } }, "telegram.features.set": FEATURES, "telegram.accounts.revoke": {}, "telegram.pairing.create": PAIRING, "telegram.pairing.current": { pairing: PAIRING }, ...over.answers,
    });
    const said: string[] = [];
    const asked: string[] = [];
    const opened: string[] = [];
    const ui: TelegramFlowUi = {
      choose: async () => undefined, confirm: async (title) => { asked.push(title); return over.confirm ?? true; }, input: async () => undefined,
      info: (m) => said.push(m), warn: (m) => said.push(m), openExternal: async (u) => { opened.push(u); return true; },
    };
    let feed: PairingView | undefined;
    const d: TelegramFlowDeps = {
      client: new TelegramClient(g.request), credential: { set: vi.fn(), remove: vi.fn(), sync: vi.fn(), configured: vi.fn() }, pairing: { set: (v) => { feed = v; }, current: () => feed },
      review: { reviewRequest: vi.fn(async () => true) }, ui, state: () => st, refresh: async () => undefined, showPairing: () => undefined, now: () => NOW,
    };
    return { d, g, said, asked, opened, feed: () => feed };
  }
  const methods = (g: { calls: { method: string }[] }): string[] => g.calls.map((c) => c.method);

  it("turning on a risky feature asks first; declining sends nothing, accepting sends confirm", async () => {
    const no = flowRig({ confirm: false });
    await toggleFeature(no.d, "operations.stop");
    expect(no.asked).toEqual(["Turn on Stop an operation?"]);
    expect(methods(no.g)).toEqual([]);
    const yes = flowRig();
    await toggleFeature(yes.d, "operations.stop");
    expect(yes.g.calls[0]).toEqual({ method: "telegram.features.set", payload: { id: "operations.stop", enabled: true, confirm: true } });
    // A safe feature needs no question.
    const safe = flowRig();
    await toggleFeature(safe.d, "telegram.help");
    expect(safe.asked).toEqual([]);
    expect(safe.g.calls[0]?.payload).toEqual({ id: "telegram.help", enabled: false });
  });

  it("refuses an unsupported or unlisted feature and capability before the gateway hears of it", async () => {
    const r = flowRig();
    await expect(toggleFeature(r.d, "tools.execute")).rejects.toThrow(/not available/);
    await expect(toggleFeature(r.d, "made.up")).rejects.toThrow(/does not list/);
    await expect(toggleFeature(r.d, "NOT A FEATURE")).rejects.toThrow();
    await expect(toggleCapability(r.d, "7000002:tools.execute")).rejects.toThrow(/not available/);
    await expect(toggleCapability(r.d, "7000002:made.up")).rejects.toThrow();
    await expect(toggleCapability(r.d, "7000099:monitoring.status")).rejects.toThrow(/no longer paired/);
    await expect(toggleCapability(r.d, "bogus")).rejects.toThrow();
    expect(methods(r.g)).toEqual([]);
  });

  it("allowing a sensitive capability asks, and a capability the role still blocks is said out loud", async () => {
    const r = flowRig();
    await toggleCapability(r.d, "7000002:approvals.list");
    expect(r.asked).toEqual(["Allow Pending approvals (names only) for Alice Tester (@alice_t)?"]);
    expect(r.g.calls[0]).toEqual({ method: "telegram.accounts.update", payload: { userId: "7000002", overrides: { "approvals.list": true } } });
    const blocked = flowRig({ answers: { "telegram.accounts.update": ACCOUNT } });
    await toggleCapability(blocked.d, "7000002:approvals.list");
    expect(blocked.said.at(-1)).toContain("no effect yet");
  });

  it("raising a role and revoking an account are confirmed; lowering a role is not", async () => {
    const up = flowRig({ confirm: false });
    await setRole(up.d, "7000002:owner");
    expect(up.asked).toHaveLength(1);
    expect(methods(up.g)).toEqual([]);
    const down = flowRig({ st: full({ telegramAccounts: parseAccounts({ accounts: [{ ...ACCOUNT, role: "operator" }] })! }) });
    await setRole(down.d, "7000002:viewer");
    expect(down.asked).toEqual([]);
    expect(methods(down.g)).toEqual(["telegram.accounts.update"]);
    const revoke = flowRig({ confirm: false });
    await revokeAccount(revoke.d, "7000002");
    expect(methods(revoke.g)).toEqual([]);
    const done = flowRig();
    await revokeAccount(done.d, "7000002");
    expect(methods(done.g)).toEqual(["telegram.accounts.revoke"]);
    await expect(setRole(done.d, "7000002:root")).rejects.toThrow();
  });

  it("a pairing code is created only while Telegram is connected and pairing is allowed, and opens only a verified link", async () => {
    const off = flowRig({ st: full({ telegram: parseStatus({ ...STATUS, state: "needs_token" })! }) });
    await generateCode(off.d);
    expect(methods(off.g)).toEqual([]);
    expect(off.said.at(-1)).toContain("connected");
    const closed = flowRig({ st: full({ telegram: parseStatus({ ...STATUS, pairingAllowed: false })! }) });
    await generateCode(closed.d);
    expect(methods(closed.g)).toEqual([]);
    const ok = flowRig();
    await generateCode(ok.d);
    expect(ok.feed()?.code).toBe(CODE);
    await openTelegram(ok.d);
    expect(ok.opened).toEqual([`https://t.me/codemcp_test_bot?start=${CODE}`]);
    const none = flowRig({ answers: { "telegram.pairing.current": { pairing: null } } });
    await openTelegram(none.d);
    expect(none.opened).toEqual([]);
  });

  it("quiet hours are shown and saved in the owner's local time while the gateway keeps UTC minutes", async () => {
    expect(utcToLocalMin(1320, -420)).toBe(1740 % 1440); // UTC+7: 22:00 UTC is 05:00 local
    expect(localToUtcMin(utcToLocalMin(30, 300), 300)).toBe(30);
    expect(localToUtcMin(5 * 60, -420)).toBe(22 * 60);
    expect(localToUtcMin(60, 120)).toBe(180);
    const off = new Date(NOW).getTimezoneOffset();
    const r = flowRig({ answers: { "telegram.notifications.set": NOTIFICATIONS, "telegram.notifications.get": NOTIFICATIONS } });
    r.d.ui.input = async () => "22:00-07:00";
    await setQuietHours(r.d, "7000002");
    expect(r.g.calls.find((c) => c.method === "telegram.notifications.set")?.payload).toEqual({ userId: "7000002", quietHours: { enabled: true, startMin: localToUtcMin(1320, off), endMin: localToUtcMin(420, off) } });
  });

  it("quiet hours accept start-end or off and nothing else", () => {
    expect(parseQuietHours("22:00-07:00")).toEqual({ startMin: 1320, endMin: 420 });
    expect(parseQuietHours(" 9:30 – 17:05 ")).toEqual({ startMin: 570, endMin: 1025 });
    expect(parseQuietHours("off")).toBe("off");
    for (const bad of ["25:00-07:00", "22:00", "22:00-22:00", "22:60-07:00", "later"]) expect(parseQuietHours(bad), bad).toBeUndefined();
  });
});
