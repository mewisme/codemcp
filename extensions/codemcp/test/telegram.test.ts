import { describe, expect, it } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import {
  TelegramClient, TelegramContractError, displayName, isAllowedExternal, isPlainQrSvg, parseAccounts, parseActivity, parseChanged, parseFeatures, parseNotifications, parsePairingView, parsePending, parseReview, parseStatus, scrubToken, shownText, telegramError,
} from "../src/ui/telegram.js";
import { ACCOUNT, ACTIVITY, BOT_TOKEN, CODE, FEATURES, IDENTITY, NOTIFICATIONS, PAIRING, QR_SVG, REQUEST, STATUS, gatewayDouble } from "./support/telegram.js";

describe("telegram answers are validated strictly", () => {
  it("accepts the contract shapes and keeps ids as strings", () => {
    expect(parseStatus(STATUS)).toMatchObject({ state: "connected", bot: { id: "9000001" }, counts: { pending: 1 }, reviewWindow: "win-1" });
    expect(parsePending({ requests: [REQUEST] })?.[0]?.identity.userId).toBe("7000001");
    expect(parsePairingView(PAIRING)?.code).toBe(CODE);
    expect(parseAccounts({ accounts: [ACCOUNT] })?.[0]).toMatchObject({ userId: "7000002", role: "viewer" });
    expect(parseFeatures(FEATURES)?.features).toHaveLength(5);
    expect(parseNotifications(NOTIFICATIONS)?.catalog).toHaveLength(3);
    expect(parseActivity(ACTIVITY)?.nextBefore).toBe(9_800_000);
    // The gateway sends the activity row id as a number.
    expect(parseActivity({ entries: [{ id: 42, atMs: 1, type: "pairing", result: "approved", summary: "s" }] })?.entries[0]?.id).toBe("42");
    expect(parseActivity({ entries: [{ id: -1, atMs: 1, type: "x", result: "y", summary: "s" }] })).toBeUndefined();
    expect(parseChanged({ revision: 4, pending: 2, reviewWindow: "w" })).toEqual({ revision: 4, pending: 2, reviewWindow: "w" });
    expect(parseChanged({ revision: 4, pending: 0, reviewWindow: null })?.reviewWindow).toBeNull();
  });

  it("rejects numeric ids, unknown enums, wrong types and oversize text instead of coercing", () => {
    expect(parseStatus({ ...STATUS, state: "on_fire" })).toBeUndefined();
    expect(parseStatus({ ...STATUS, enabled: "yes" })).toBeUndefined();
    expect(parseStatus({ ...STATUS, bot: { id: 9000001, username: "codemcp_test_bot", name: "x" } })).toBeUndefined();
    expect(parseStatus({ ...STATUS, counts: { accounts: -1, pending: 0 } })).toBeUndefined();
    expect(parseStatus({ ...STATUS, polling: { lastErrorCode: 5 } })).toBeUndefined();
    expect(parseStatus(null)).toBeUndefined();
    expect(parseStatus([])).toBeUndefined();
    expect(parsePending({ requests: [{ ...REQUEST, identity: { ...IDENTITY, userId: 7000001 } }] })).toBeUndefined();
    expect(parsePending({ requests: [{ ...REQUEST, identity: { ...IDENTITY, userId: "0" } }] })).toBeUndefined();
    expect(parsePending({ requests: [{ ...REQUEST, identity: { ...IDENTITY, firstName: "x".repeat(129) } }] })).toBeUndefined();
    expect(parsePending({ requests: [{ ...REQUEST, state: "approved-ish" }] })).toBeUndefined();
    expect(parseAccounts({ accounts: [{ ...ACCOUNT, role: "root" }] })).toBeUndefined();
    expect(parseAccounts({ accounts: [{ ...ACCOUNT, capabilities: { "Not A Capability": true } }] })).toBeUndefined();
    expect(parseFeatures({ ...FEATURES, features: [{ ...FEATURES.features[0], id: "../../etc" }] })).toBeUndefined();
    expect(parseNotifications({ ...NOTIFICATIONS, accounts: [{ userId: "7000002", prefs: { events: {}, level: "loud", mode: "immediate", quietHours: null } }] })).toBeUndefined();
    expect(parseNotifications({ ...NOTIFICATIONS, accounts: [{ userId: "7000002", prefs: { events: {}, level: "minimal", mode: "muted", quietHours: { enabled: true, startMin: 1440, endMin: 0 } } }] })).toBeUndefined();
    expect(parseActivity({ entries: [{ id: "a", atMs: 1, type: "x", result: "y", summary: "s", userId: 5 }] })).toBeUndefined();
    expect(parseReview({ request: REQUEST, decisionToken: "has spaces!" })).toBeUndefined();
    expect(parseChanged({ revision: "1", pending: 0 })).toBeUndefined();
  });

  it("reads every error code the gateway sends, and one it does not know as an unknown error", () => {
    // `ApiError::safe_code`, the poller's own codes, and the codes the manager sets.
    for (const code of ["unauthorized", "forbidden", "webhook_active", "conflict", "rate_limited", "server", "network", "bad_request", "invalid_config", "storage", "handler_retry"]) {
      expect(parseStatus({ ...STATUS, state: "reconnecting", polling: { lastErrorCode: code } })?.polling.lastErrorCode, code).toBe(code);
    }
    expect(parseStatus({ ...STATUS, state: "reconnecting", polling: { lastErrorCode: "mystery" } })?.polling.lastErrorCode).toBe("unknown");
  });

  it("reads why the storage is unavailable and ignores a reason it does not know", () => {
    expect(parseStatus({ ...STATUS, state: "unavailable", storage: "unavailable", storageReason: "corrupt" })?.storageReason).toBe("corrupt");
    const odd = parseStatus({ ...STATUS, state: "unavailable", storage: "unavailable", storageReason: "gremlins" });
    expect(odd).toMatchObject({ storage: "unavailable" });
    expect(odd).not.toHaveProperty("storageReason");
  });

  it("keeps a list readable when one account reports an odd language code", () => {
    const odd = "xx-custom-pack!";
    const requests = parsePending({ requests: [REQUEST, { ...REQUEST, requestId: "req-2", identity: { ...IDENTITY, languageCode: odd } }] });
    expect(requests).toHaveLength(2);
    expect(requests?.[1]?.identity).not.toHaveProperty("languageCode");
    const accounts = parseAccounts({ accounts: [{ ...ACCOUNT, languageCode: odd }, { ...ACCOUNT, languageCode: "pt-br" }] });
    expect(accounts?.map((a) => a.languageCode)).toEqual([undefined, "pt-br"]);
  });

  it("only believes a pairing view whose link carries exactly its own code and whose picture is a plain svg", () => {
    expect(parsePairingView({ ...PAIRING, link: `https://t.me/codemcp_test_bot?start=OTHERCODE0123456789abc` })).toBeUndefined();
    expect(parsePairingView({ ...PAIRING, link: `https://evil.example/codemcp_test_bot?start=${CODE}` })).toBeUndefined();
    expect(parsePairingView({ ...PAIRING, link: `https://t.me/codemcp_test_bot?start=${CODE}&x=1` })).toBeUndefined();
    expect(parsePairingView({ ...PAIRING, code: "short" })).toBeUndefined();
    expect(parsePairingView({ ...PAIRING, qrSvg: "<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>" })).toBeUndefined();
  });

  it("accepts a QR picture made of rects and paths and refuses anything that could run or fetch", () => {
    expect(isPlainQrSvg(QR_SVG)).toBe(true);
    expect(isPlainQrSvg(`<?xml version="1.0"?>\n${QR_SVG}\n`)).toBe(true);
    const bad = [
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div/></foreignObject></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="https://evil.example"><rect width="1" height="1"/></a></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><use href="#x"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url(https://evil.example)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(#x)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" href="x"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><!-- c --></svg>',
      '<!DOCTYPE svg [<!ENTITY x "y">]><svg xmlns="http://www.w3.org/2000/svg"/>',
      '<svg xmlns="http://www.w3.org/2000/svg">text</svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"></svg><svg xmlns="http://www.w3.org/2000/svg"></svg>',
      '<svg xmlns="http://evil.example/svg"></svg>',
      '<rect width="1" height="1"/>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"></svg>',
      "",
    ];
    for (const s of bad) expect(isPlainQrSvg(s), s).toBe(false);
    expect(isPlainQrSvg(`<svg xmlns="http://www.w3.org/2000/svg">${"<rect width=\"1\" height=\"1\"/>".repeat(10_000)}</svg>`)).toBe(false); // over the size bound
  });
});

describe("secrets and hostile text", () => {
  it("scrubs anything shaped like a bot token from error text", () => {
    expect(scrubToken(`failed at https://api.telegram.org/bot${BOT_TOKEN}/getMe`)).not.toContain("TEST_fake_token_value");
    expect(scrubToken(`bad ${BOT_TOKEN}`, BOT_TOKEN)).toBe("bad <token>");
    expect(telegramError(new Error(`Telegram said no for ${BOT_TOKEN}`), BOT_TOKEN)).not.toContain(BOT_TOKEN);
    expect(telegramError(new ProtocolError("Conflict", "x"))).toContain("changed meanwhile");
  });

  it("neutralises control and bidirectional characters, flattens whitespace and bounds names", () => {
    const evil = "Eve\u202Etxt.exe\u0000\n\nnext";
    const shown = shownText(evil);
    // eslint-disable-next-line no-control-regex
    expect(shown).not.toMatch(/[\u202E\u0000\n]/);
    expect(shown).toContain("⟦U+202E⟧");
    expect(shownText("x".repeat(500), 50)).toHaveLength(50);
    expect(displayName({ firstName: "<img src=x onerror=alert(1)>", username: "a_b" })).toBe("<img src=x onerror=alert(1)> (@a_b)"); // text only: pages never render markup
  });

  it("allows only BotFather and a pairing link shape to be opened outside the editor", () => {
    expect(isAllowedExternal("https://t.me/BotFather")).toBe(true);
    expect(isAllowedExternal(`https://t.me/codemcp_test_bot?start=${CODE}`)).toBe(true);
    for (const u of ["https://t.me/BotFather/", "https://evil.example/", "http://t.me/BotFather", "https://t.me.evil.example/x?start=a", "https://t.me/codemcp_test_bot?start=a&b=c", "javascript:alert(1)", "https://t.me/x?start=a b"]) expect(isAllowedExternal(u), u).toBe(false);
  });
});

describe("the typed client", () => {
  it("calls exactly the contract methods with the contract payloads and validates what comes back", async () => {
    const g = gatewayDouble({
      "telegram.status": STATUS, "telegram.setCredential": STATUS, "telegram.pairing.create": PAIRING, "telegram.pairing.current": { pairing: null }, "telegram.pairing.pending": { requests: [REQUEST] },
      "telegram.pairing.review": { request: REQUEST, decisionToken: "tok-ABC123" }, "telegram.pairing.decide": { request: { ...REQUEST, state: "approved" }, account: ACCOUNT },
      "telegram.accounts.update": ACCOUNT, "telegram.features.set": FEATURES, "telegram.notifications.set": NOTIFICATIONS, "telegram.activity.list": ACTIVITY,
    });
    const c = new TelegramClient(g.request);
    await c.status();
    await c.setCredential(BOT_TOKEN);
    await c.pairingCreate();
    expect(await c.pairingCurrent()).toBeNull();
    await c.pairingPending();
    expect((await c.pairingReview("req-1")).decisionToken).toBe("tok-ABC123");
    expect((await c.pairingDecide("req-1", "tok-ABC123", true)).account?.userId).toBe("7000002");
    await c.accountsUpdate("7000002", { role: "operator", overrides: { "monitoring.logs": null } });
    await c.featuresSet("approvals.list", true, true);
    await c.notificationsSet({ userId: "7000002", level: "minimal" });
    await c.activityList({ before: 5 });
    expect(g.calls.map((x) => x.method)).toEqual(["telegram.status", "telegram.setCredential", "telegram.pairing.create", "telegram.pairing.current", "telegram.pairing.pending", "telegram.pairing.review", "telegram.pairing.decide", "telegram.accounts.update", "telegram.features.set", "telegram.notifications.set", "telegram.activity.list"]);
    expect(g.calls[1]?.payload).toEqual({ token: BOT_TOKEN });
    expect(g.calls[6]?.payload).toEqual({ requestId: "req-1", decisionToken: "tok-ABC123", approve: true });
    expect(g.calls[7]?.payload).toEqual({ userId: "7000002", role: "operator", overrides: { "monitoring.logs": null } });
    expect(g.calls[8]?.payload).toEqual({ id: "approvals.list", enabled: true, confirm: true });
    expect(g.calls[10]?.payload).toEqual({ limit: 25, before: 5 });
  });

  it("refuses an answer of the wrong shape and never lets a page-supplied id through malformed", async () => {
    const c = new TelegramClient(gatewayDouble({ "telegram.status": { ...STATUS, state: "weird" }, "telegram.accounts.disable": ACCOUNT }).request);
    await expect(c.status()).rejects.toBeInstanceOf(TelegramContractError);
    await expect(c.accountsDisable("not-a-number", true)).rejects.toThrow(/Telegram user id/);
    await expect(c.accountsRevoke("-5")).rejects.toThrow(/Telegram user id/);
    await expect(c.featuresSet("a b", true)).rejects.toThrow(/feature id/);
    await expect(c.pairingReview("bad id!")).rejects.toThrow(/request id/);
    await expect(c.pairingDecide("req-1", "bad token!", true)).rejects.toThrow(/decision/);
  });

  it("never lets the token out through an error", async () => {
    const c = new TelegramClient(gatewayDouble({ "telegram.setCredential": new ProtocolError("Internal", `getMe failed for ${BOT_TOKEN}`) }).request);
    const err = await c.setCredential(BOT_TOKEN).catch((e: unknown) => e);
    expect(String((err as Error).message)).not.toContain("TEST_fake_token_value");
  });
});
