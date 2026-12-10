import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Approvals, type ApprovalDeps, type ApprovalRequest } from "../src/ui/approvals.js";
import { answerOf, CANCEL_LABEL, choiceLines, confirmLines, detailSentences } from "../src/ui/confirm-pick.js";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "..", "src");
const inventory = readFileSync(join(here, "..", "..", "..", "docs", "development", "native-ux.md"), "utf8");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : n.endsWith(".ts") ? [join(dir, n)] : []));
}
const rel = (f: string): string => relative(join(here, ".."), f).replace(/\\/g, "/");

/** Files that may use `{ modal: true }`; every entry needs a justification in the inventory. */
const MODAL_ALLOW_LIST: string[] = [];

describe("native UX conventions", () => {
  it("never opens an OS-style modal outside the allow-list", () => {
    const offenders = files(src).filter((f) => /modal:\s*true/.test(readFileSync(f, "utf8"))).map(rel).filter((f) => !MODAL_ALLOW_LIST.includes(f));
    expect(offenders).toEqual([]);
  });

  it("lists every file that shows a notification, Quick Pick or Input Box in the inventory", () => {
    const using = files(src).filter((f) => /show(Warning|Information|Error)Message|showQuickPick|showInputBox|createQuickPick/.test(readFileSync(f, "utf8"))).map((f) => rel(f).replace(/^src\//, "src/"));
    const missing = using.filter((f) => !inventory.includes(`\`${f}\``));
    expect(missing).toEqual([]);
  });

  it("confirms with Cancel first and never preselects the confirming line", () => {
    const lines = confirmLines("It stops the task. Nothing is undone.", "Cancel task").filter((l) => l.separator !== true);
    expect(lines.map((l) => l.label)).toEqual([CANCEL_LABEL, "Cancel task"]);
    expect(lines[0]?.value).toBe(CANCEL_LABEL);
    expect(lines[1]?.detail).toBe("It stops the task. Nothing is undone.");
    expect(answerOf(CANCEL_LABEL)).toBeUndefined();
    expect(answerOf(undefined)).toBeUndefined();
    expect(answerOf("Cancel task")).toBe("Cancel task");
  });

  it("keeps every sentence of the detail visible and ends a choice with Cancel", () => {
    expect(detailSentences("One thing. Another thing!\nThird")).toEqual(["One thing.", "Another thing!", "Third"]);
    const l = choiceLines("Switch the chat.", ["Re-check", "Use an ordinary chat"]).filter((x) => x.separator !== true);
    expect(l.map((x) => x.label)).toEqual(["Re-check", "Use an ordinary chat", CANCEL_LABEL]);
  });
});

describe("approval prompts", () => {
  const req = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({ approvalId: "a", fingerprint: "f".repeat(64), expiresAtUnixMs: 10_000, tool: "run_command", category: "execute", principal: "p", transport: "t", workspaceIdentity: "ws:a", generation: 1, operationId: "o", summary: ["Command: ls"], sessionScope: null, subject: null, preview: null, ...over });
  const deps = (prompted: unknown[], over: Partial<ApprovalDeps> = {}): ApprovalDeps => ({ now: () => 1000, trusted: async () => true, lease: () => ({ generation: 1, workspaceIdentity: "ws:a" }), prompt: async (r) => { prompted.push(r); return "allowOnce"; }, log: () => undefined, ...over });

  it("opens no prompt for requests that are refused before the person is asked", async () => {
    const prompted: unknown[] = [];
    await expect(new Approvals(deps(prompted, { now: () => 20_000 })).handle(req())).rejects.toThrow();
    await expect(new Approvals(deps(prompted, { lease: () => undefined })).handle(req())).rejects.toThrow();
    await expect(new Approvals(deps(prompted, { trusted: async () => false })).handle(req())).rejects.toThrow();
    expect(prompted).toEqual([]);
  });

  it("is reachable only through the gateway's ui.approve handler", () => {
    const uses = files(src).filter((f) => /\.handle\(payload\)|createApprovalPrompt\(|new Approvals\(/.test(readFileSync(f, "utf8"))).map(rel).filter((f) => f !== "src/ui/approvals.ts" && f !== "src/ui/approval-detail.ts");
    expect(uses).toEqual(["src/ui/activate.ts"]);
    const activate = readFileSync(join(src, "ui", "activate.ts"), "utf8");
    expect(activate.match(/approvals\.current\.handle\(/g)).toHaveLength(1);
    expect(activate).toMatch(/approve: \(payload\) => \(approvals\.current \? approvals\.current\.handle\(payload\)/);
  });
});
