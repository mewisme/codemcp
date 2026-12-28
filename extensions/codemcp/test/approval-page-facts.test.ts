// What the approval page shows of a command: the exact text once, localized facts instead of repeated gateway lines, and every
// line that says something else still on the page.
import { describe, expect, it } from "vitest";
import { detailModel, detailView } from "../src/ui/approval-detail.js";
import { planPreviews, SnapshotRegistry, type PreviewLink } from "../src/ui/approval-preview.js";
import type { ApprovalRequest, PreviewSource } from "../src/ui/approvals.js";
import type { DecisionView } from "../src/ui/decision-model.js";

const AUTO_SHELL = "embedded bash engine (bundled; not a sandbox); only if the host has none: PowerShell 7, Windows PowerShell, cmd.exe (Windows) or /bin/sh";
const SESSION_DIR = "(the session's current directory; the workspace root when this call starts the session)";
const COMMAND = "echo --x ++x";

const req = (summary: string[], preview: Partial<PreviewSource> = {}, over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  approvalId: "apr-1", fingerprint: "f".repeat(64), expiresAtUnixMs: 10_000, tool: "run_command", category: "execute", principal: "local-token",
  transport: "local-http", workspaceIdentity: "ws1:a", generation: 1, operationId: "op-1", sessionScope: "Allow this exact command for the session", subject: null,
  summary, preview: { kind: "command", complete: true, bytes: COMMAND.length, sha256: "0".repeat(64), text: COMMAND, cwd: "", root: 0, engine: "embedded", ...preview }, ...over,
});

function page(r: ApprovalRequest): DecisionView {
  const plan = planPreviews(r, undefined, { shell: { family: "powershell", name: "pwsh.exe" } });
  const registry = new SnapshotRegistry();
  const links = plan.specs.flatMap((spec) => registry.add("o", spec) ?? []) as PreviewLink[];
  return detailView(detailModel(r, { workspace: "demo", remote: "local" }, undefined, undefined, { plan, links, now: 0 }));
}
/** Everything the page shows without opening the disclosure. */
const onPage = (v: DecisionView): string => JSON.stringify(v.sections.filter((s) => s.kind !== "details"));
const facts = (v: DecisionView): Record<string, string> => Object.fromEntries(v.sections.flatMap((s) => (s.kind === "facts" ? s.facts.map((f) => [f.label, f.value]) : [])));
const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;
const lines = (dir: string, extra: string[] = []): string[] => [`Command: ${COMMAND}`, `Directory: ${dir}`, "Workspace root index: 0", "Timeout: 120000 ms", `Shell: ${AUTO_SHELL}`, ...extra];

describe("approval page: a command", () => {
  it("shows the command and each fact once, keeping the shell fallback and every raw line behind the disclosure", () => {
    const summary = lines("(workspace root)");
    const v = page(req(summary));
    const shown = onPage(v);
    expect(count(shown, COMMAND)).toBe(1);
    for (const raw of ["Command:", "Directory: ", "Workspace root index", "120000", "Shell: embedded"]) expect(shown, raw).not.toContain(raw);
    expect(facts(v)).toMatchObject({ Workspace: "demo — local · root 0", Directory: "(workspace root)", Timeout: "120 s" });
    expect(facts(v)["Shell"]).toMatch(/not a sandbox.*PowerShell 7.*cmd\.exe.*\/bin\/sh/);
    expect(v.sections.find((s) => s.kind === "details")).toMatchObject({ lines: summary, facts: [{ value: "run_command (execute)" }, {}] });
    expect(v.tool).toBe("run_command");
    expect(facts(v)).not.toHaveProperty("Tool");
    expect(v.sections.find((s) => s.kind === "code")).toMatchObject({ text: COMMAND, open: [{ label: "Open in Editor" }] });
    expect(v.sections.some((s) => s.kind === "previews")).toBe(false);
  });

  it("names the session and its rules without inventing a directory", () => {
    const v = page(req(lines(SESSION_DIR, ["Session: vqa (state persists between calls)"]), { inSession: true }));
    expect(facts(v)["Directory"]).toBe("Current directory of session vqa");
    expect(v.sections.filter((s) => s.kind === "alert")).toMatchObject([{ detail: expect.stringMatching(/vqa.*workspace root/) }]);
    expect(onPage(v)).not.toContain(SESSION_DIR);
  });

  it("keeps on the page every line that says something else", () => {
    const differing = ["Command: echo other", "Directory: elsewhere", "Workspace root index: 3", "Shell: fish", "WARNING: new kind of line"];
    const v = page(req(differing, { cwd: "pkg" }));
    for (const line of differing) expect(onPage(v), line).toContain(line.slice(line.indexOf(": ") + 2));
  });

  it("says when the command keeps running in the background", () => {
    const v = page(req([`Command (runs in the background): ${COMMAND}`, "Timeout: 1500 ms"], {}, { tool: "process_start" }));
    expect(facts(v)).toMatchObject({ Runs: "In the background", Timeout: "1500 ms" });
  });
});

describe("approval page: a code cell", () => {
  const code = "print('x')";
  it("shows the code once and keeps the not-a-sandbox and background warnings", () => {
    const summary = [
      "Run Python code on the python runtime in session default (globals persist between cells)",
      "ARBITRARY CODE, NOT A SANDBOX: it runs with your user's rights and can read and write your files, start programs and use the network. Review the code below; the whole cell is in the preview.",
      "Workspace root index: 0",
      "Timeout: 600000 ms",
      "BACKGROUND: after 5000 ms the call returns and this code KEEPS RUNNING in the background (visible and stoppable in Operations) until it ends or its timeout passes. It cannot call CodeMCP tools once it is in the background.",
      `Code (${code.length} bytes, sha256 abcdef…):\n${code}`,
    ];
    const v = page(req(summary, { kind: "code", text: code, language: "py", runtime: "python" }, { tool: "execute" }));
    expect(count(onPage(v), code)).toBe(1);
    expect(facts(v)).toMatchObject({ Kernel: "Session default: globals persist between cells", Timeout: "600 s", Workspace: "demo — local · root 0" });
    expect(v.sections.filter((s) => s.kind === "alert").map((s) => s.text)).toEqual([expect.stringContaining("not a sandbox"), expect.stringContaining("background")]);
    expect(v.sections.some((s) => s.kind === "text")).toBe(false);
  });
});

describe("approval page: a stored proposal", () => {
  it("opens the diffs and the patch from the diff's toolbar and keeps the stale-file rule", () => {
    const r = req(["Apply the previewed edit proposal prop-1", "The files and changes are in the proposal; review them in the CodeMCP view before allowing.", "The proposal is refused if any file changed since it was previewed."], {}, { tool: "edit_apply", category: "write", preview: null, subject: { kind: "proposal", id: "prop-1" } });
    const subject = { kind: "proposal" as const, id: "prop-1", text: "--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n---count;\n+++count;\n", stale: false };
    const plan = planPreviews(r, subject, { files: [{ path: "x.js", root: 0, before: "--count;\n", after: "++count;\n" }] });
    const registry = new SnapshotRegistry();
    const links = plan.specs.flatMap((spec) => registry.add("o", spec) ?? []);
    const v = detailView(detailModel(r, { workspace: "demo", remote: "local" }, subject, undefined, { plan, links, now: 0 }));
    const diff = v.sections.find((s) => s.kind === "code");
    expect(diff).toMatchObject({ diff: true, text: subject.text, open: [{ label: "Open native diff" }, { label: "View patch" }] });
    expect(v.sections.filter((s) => s.kind === "alert").map((s) => s.text)).toEqual([expect.stringContaining("refused")]);
    expect(v.sections.some((s) => s.kind === "text" || s.kind === "previews")).toBe(false);
    expect(v.meta).toBe("1 file · JavaScript");
  });
});
