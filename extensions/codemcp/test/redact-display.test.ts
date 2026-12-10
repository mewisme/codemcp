import { describe, expect, it } from "vitest";
import { displayCommand } from "../src/workspace/redact.js";

describe("displayCommand (terminal titles and labels)", () => {
  const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

  it("masks first and cuts after, so a cut can never leave the first half of a token", () => {
    // The token starts 10 characters before the cut: cutting first would keep 10 characters of it, too short for any pattern to mask.
    const cmd = `${"a".repeat(30)} ${token} tail`;
    for (const max of [38, 40, 45, 60]) {
      const shown = displayCommand(cmd, max, {});
      expect(shown.length).toBeLessThanOrEqual(max);
      expect(shown).not.toContain("ghp_");
    }
  });

  it("masks the secret values of the environment, flattens whitespace and never changes short text", () => {
    expect(displayCommand("deploy\n  --key  hunter2-hunter2-hunter2", 80, { DEPLOY_API_KEY: "hunter2-hunter2-hunter2" })).toBe("deploy --key ***");
    expect(displayCommand("npm test", 40, {})).toBe("npm test");
  });
});
