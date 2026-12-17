import { describe, expect, it } from "vitest";
import { migrateProfiles, type MigrationDeps } from "../src/ui/profile-migration.js";

function harness(replies: Record<string, Record<string, unknown>>, answer: (buttons: string[]) => string | undefined) {
  const calls: string[] = [];
  const shown: string[] = [];
  const asked: { message: string; detail: string }[] = [];
  const d: MigrationDeps = {
    gateway: async (method, payload) => { calls.push(`${method}:${JSON.stringify(payload)}`); return replies[method] ?? {}; },
    choose: async (message, detail, buttons) => { asked.push({ message, detail }); return answer(buttons); },
    info: (m) => shown.push(m),
    log: () => undefined,
  };
  return { d, calls, shown, asked };
}

describe("profile migration", () => {
  it("asks nothing when there is nothing to move", async () => {
    const h = harness({ "accounts.migrate": { state: "none" } }, () => undefined);
    await migrateProfiles(h.d);
    expect(h.asked).toHaveLength(0);
    expect(h.shown).toHaveLength(0);
    expect(h.calls).toEqual(["accounts.migrate:{}"]);
  });

  it("says so when the sign-ins moved and the old profiles are gone", async () => {
    const h = harness({ "accounts.migrate": { state: "done" } }, () => undefined);
    await migrateProfiles(h.d);
    expect(h.shown).toHaveLength(1);
    expect(h.asked).toHaveLength(0);
  });

  const failed = { state: "needs_decision", results: [{ name: "Gemini Web", ok: false, reason: "no_cookies" }, { name: "ChatGPT Web", ok: true, reason: null }] };

  it("names only the accounts that did not carry over and deletes when told to", async () => {
    const h = harness({ "accounts.migrate": failed, "accounts.migrateResolve": { state: "done", leftover: 0 } }, (b) => b[0]);
    await migrateProfiles(h.d);
    expect(h.asked[0]?.detail).toContain("Gemini Web");
    expect(h.asked[0]?.detail).not.toContain("ChatGPT Web");
    expect(h.calls.at(-1)).toBe('accounts.migrateResolve:{"action":"delete"}');
    expect(h.shown).toHaveLength(1);
  });

  it("keeps the old profiles when told to, and does not decide when the question is dismissed", async () => {
    const keep = harness({ "accounts.migrate": failed }, (b) => b[1]);
    await migrateProfiles(keep.d);
    expect(keep.calls.at(-1)).toBe('accounts.migrateResolve:{"action":"keep"}');
    const dismissed = harness({ "accounts.migrate": failed }, () => undefined);
    await migrateProfiles(dismissed.d);
    expect(dismissed.calls).toEqual(["accounts.migrate:{}"]);
  });
});
