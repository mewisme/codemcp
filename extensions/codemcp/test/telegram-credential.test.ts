import { describe, expect, it } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import { TELEGRAM_TOKEN_SECRET, TelegramCredential } from "../src/ui/telegram-credential.js";
import { PairingFeed } from "../src/ui/telegram-pairing.js";
import { FIELD_BY_ID, FORM_BY_ID, checkSecret } from "../src/ui/forms/registry.js";
import { decodeFormSubmit } from "../src/ui/forms/decode.js";
import { parsePairingView, parseStatus, type PairingView, type TelegramStatus } from "../src/ui/telegram.js";
import { BOT_TOKEN, PAIRING, STATUS } from "./support/telegram.js";

const status = (): TelegramStatus => parseStatus(STATUS) as TelegramStatus;

function rig(over: { attached?: boolean; failWith?: Error } = {}) {
  const st = { secret: undefined as string | undefined, sent: [] as string[], cleared: 0, attached: over.attached ?? true, changed: 0, logs: [] as string[], failWith: over.failWith };
  const cred = new TelegramCredential({
    secrets: { get: async () => st.secret, store: async (v) => { st.secret = v; }, delete: async () => { st.secret = undefined; } },
    client: {
      setCredential: async (t) => { st.sent.push(t); if (st.failWith) throw st.failWith; return status(); },
      clearCredential: async () => { st.cleared++; return status(); },
    },
    attached: () => st.attached,
    changed: () => { st.changed++; },
    log: (l) => st.logs.push(l),
  });
  return { st, cred };
}

describe("the bot token", () => {
  it("lives under one fixed secret key and is a secret field a page cannot redirect", () => {
    expect(TELEGRAM_TOKEN_SECRET).toBe("codemcp.telegram.botToken");
    const f = FIELD_BY_ID.get("telegram.botToken");
    expect(f?.kind).toBe("secret");
    expect(f?.storage).toEqual({ kind: "secret", secret: "telegram.botToken" });
    expect(FORM_BY_ID.get("telegram.config")?.fields).toEqual(["telegram.botToken"]);
    // A page names only the field id; a secret key name, or a setting key for the token, is not a field.
    expect(decodeFormSubmit({ type: "form.submit", formId: "telegram.config", schemaVersion: 1, revision: "r", mode: "all", changes: {}, secrets: { "codemcp.telegram.botToken": { op: "replace", value: "x", base: "b" } } })).toBeUndefined();
    expect(checkSecret("telegram.botToken", BOT_TOKEN)).toBeUndefined();
    for (const bad of ["", "no-colon-here", "123:short", "abc:DEFGHIJKLMN", `${BOT_TOKEN} x`, "123456:" + "a".repeat(200)]) expect(checkSecret("telegram.botToken", bad), bad).toBeDefined();
  });

  it("is stored, then sent to the gateway, and never comes back out", async () => {
    const { st, cred } = rig();
    const s = await cred.set(`  ${BOT_TOKEN}  `);
    expect(st.secret).toBe(BOT_TOKEN);
    expect(st.sent).toEqual([BOT_TOKEN]);
    expect(JSON.stringify(s)).not.toContain("TEST_fake_token_value");
    expect(await cred.configured()).toBe(true);
    expect(st.logs.join("\n")).not.toContain("TEST_fake_token_value");
  });

  it("refuses text that cannot be a bot token before storing anything", async () => {
    const { st, cred } = rig();
    await expect(cred.set("not a token")).rejects.toThrow();
    expect(st.secret).toBeUndefined();
    expect(st.sent).toEqual([]);
  });

  it("is sent again on every gateway link, once per link, and after the person edits it", async () => {
    const { st, cred } = rig();
    st.secret = BOT_TOKEN;
    await cred.sync();
    await cred.sync(); // same link: nothing new to send
    expect(st.sent).toEqual([BOT_TOKEN]);
    cred.linkDown(); // gateway restart => it forgot the token
    await cred.sync();
    expect(st.sent).toEqual([BOT_TOKEN, BOT_TOKEN]);
    st.secret = "654321:TEST_other_token_value";
    await cred.sync();
    expect(st.sent.at(-1)).toBe("654321:TEST_other_token_value");
    await cred.sync(true); // Reconnect resends on demand
    expect(st.sent).toHaveLength(4);
  });

  it("sends nothing while detached or without a token, and keeps the token for the next link", async () => {
    const a = rig({ attached: false });
    a.st.secret = BOT_TOKEN;
    expect(await a.cred.sync()).toBeUndefined();
    expect(a.st.sent).toEqual([]);
    a.st.attached = true;
    await a.cred.sync();
    expect(a.st.sent).toEqual([BOT_TOKEN]);
    const b = rig();
    expect(await b.cred.sync()).toBeUndefined();
    expect(b.st.sent).toEqual([]);
  });

  it("removing deletes the secret and tells an attached gateway to forget it", async () => {
    const { st, cred } = rig();
    await cred.set(BOT_TOKEN);
    await cred.remove();
    expect(st.secret).toBeUndefined();
    expect(st.cleared).toBe(1);
    await cred.sync();
    expect(st.sent).toHaveLength(1); // nothing sent after removal
    const d = rig({ attached: false });
    d.st.secret = BOT_TOKEN;
    await d.cred.remove();
    expect(d.st.secret).toBeUndefined();
    expect(d.st.cleared).toBe(0);
  });

  it("a gateway failure is reported without the token in the message or the log", async () => {
    const { st, cred } = rig({ failWith: new ProtocolError("Internal", `getMe failed for ${BOT_TOKEN}`) });
    const err = await cred.set(BOT_TOKEN).catch((e: unknown) => e);
    expect(String((err as Error).message)).not.toContain("TEST_fake_token_value");
    expect(st.logs.join("\n")).not.toContain("TEST_fake_token_value");
    expect(st.secret).toBe(BOT_TOKEN); // kept so a reconnect can try again
  });
});

describe("the live pairing code", () => {
  function feedRig() {
    let now = 9_990_000;
    let current: PairingView | null = parsePairingView(PAIRING) as PairingView;
    const timers: { fn: () => void; at: number; id: number }[] = [];
    let id = 1;
    const st = { changed: 0, asked: 0, attached: true };
    const feed = new PairingFeed({
      client: { pairingCurrent: async () => { st.asked++; return current; } },
      attached: () => st.attached,
      now: () => now,
      setTimeout: (fn, ms) => { const t = { fn, at: now + ms, id: id++ }; timers.push(t); return t.id; },
      clearTimeout: (h) => { const i = timers.findIndex((t) => t.id === h); if (i >= 0) timers.splice(i, 1); },
      changed: () => { st.changed++; },
      log: () => undefined,
    });
    const advance = async (ms: number): Promise<void> => {
      const end = now + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const t = timers[0];
        if (!t || t.at > end) break;
        timers.shift(); now = t.at; t.fn();
        for (let i = 0; i < 6; i++) await Promise.resolve();
      }
      now = end;
    };
    return { feed, st, advance, setCurrent: (v: PairingView | null) => { current = v; }, timers };
  }
  const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

  it("is fetched only while something shows it and dropped the moment nothing does", async () => {
    const r = feedRig();
    expect(r.feed.current()).toBeUndefined();
    expect(r.st.asked).toBe(0);
    const hold = r.feed.watch();
    await flush();
    expect(r.feed.current()?.code).toBeDefined();
    hold.dispose();
    expect(r.feed.current()).toBeUndefined();
    expect(r.timers).toHaveLength(0);
  });

  it("is dropped when it expires, when the gateway no longer reports it and when the link drops", async () => {
    const r = feedRig();
    r.feed.watch();
    await flush();
    await r.advance(PAIRING.expiresAtMs - 9_990_000 + 1);
    expect(r.feed.current()).toBeUndefined();

    const s = feedRig();
    s.feed.watch();
    await flush();
    s.setCurrent(null); // consumed or cancelled elsewhere
    await s.advance(2500);
    expect(s.feed.current()).toBeUndefined();

    const l = feedRig();
    l.feed.watch();
    await flush();
    l.feed.linkDown();
    expect(l.feed.current()).toBeUndefined();
  });

  it("a code created by a command is kept only while a page is watching, and a regenerated code replaces the old one", async () => {
    const r = feedRig();
    r.feed.set(parsePairingView(PAIRING));
    expect(r.feed.current()).toBeUndefined(); // nobody watching
    r.feed.watch();
    await flush();
    const other = { ...(parsePairingView(PAIRING) as PairingView), sessionId: "sess-2" };
    r.setCurrent(other);
    await r.advance(2500);
    expect(r.feed.current()?.sessionId).toBe("sess-2");
  });
});
