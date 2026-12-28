import { describe, expect, it, vi } from "vitest";
import { mayActivateHere } from "../src/ui/switch-confirm.js";

const OTHER = { state: "active", role: "other", holderLabel: "api" } as const;

describe("activating while another window holds the workspace", () => {
  it("asks first, naming that window and the work that ends there, and follows the answer", async () => {
    for (const answer of [true, false]) {
      const confirm = vi.fn(async () => answer);
      // The command can be run with an unrelated argument (a menu passes its item): that is no confirmation.
      expect(await mayActivateHere(OTHER, { confirmed: "yes" }, async () => ["npm run dev"], confirm)).toBe(answer);
      expect(confirm).toHaveBeenCalledWith({ holder: "api", work: ["npm run dev"] });
    }
  });

  it("does not ask when nothing is taken from another window, or the request is already confirmed", async () => {
    const confirm = vi.fn(async () => false);
    const work = vi.fn(async () => []);
    expect(await mayActivateHere({ state: "none", role: "other", holderLabel: null }, undefined, work, confirm)).toBe(true);
    expect(await mayActivateHere({ ...OTHER, role: "holder" }, undefined, work, confirm)).toBe(true);
    expect(await mayActivateHere(OTHER, { confirmed: true }, work, confirm)).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(work).not.toHaveBeenCalled();
  });
});
