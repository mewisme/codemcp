import { describe, expect, it } from "vitest";
import { testBackend, type BrowserSettingsDeps } from "../src/ui/browser-settings.js";

function harness(reply: Record<string, unknown>) {
  const messages: string[] = [];
  const d: BrowserSettingsDeps = {
    gateway: async () => reply,
    ui: { info: (m) => messages.push(`info:${m}`), warn: (m) => messages.push(`warn:${m}`) },
  };
  return { d, messages };
}

describe("browser test action", () => {
  it("reports a working Camoufox", async () => {
    const h = harness({ ok: true });
    expect((await testBackend(h.d)).ok).toBe(true);
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]).toMatch(/^info:/);
  });

  it("warns with the gateway's reason when it is not usable", async () => {
    const h = harness({ ok: false, message: "Camoufox is not installed" });
    const r = await testBackend(h.d);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("Camoufox is not installed");
    expect(h.messages[0]).toMatch(/^warn:/);
  });
});
