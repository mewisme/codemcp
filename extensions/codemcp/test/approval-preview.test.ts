import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  MAX_OWNER_BYTES, PreviewGate, SnapshotRegistry, languageForCode, languageForPath, languageForShell, parseHostPreview, planPreviews, safeName, snapshotIdOf,
  type PreviewSpec,
} from "../src/ui/approval-preview.js";
import { parseRequest, type ApprovalRequest, type PreviewSource } from "../src/ui/approvals.js";

const sha = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const src = (text: string, over: Partial<PreviewSource> = {}): PreviewSource => ({ kind: "command", complete: true, bytes: Buffer.byteLength(text, "utf8"), sha256: sha(text), text, ...over });
const req = (tool: string, preview: PreviewSource | null, over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  approvalId: "a", fingerprint: "f".repeat(64), expiresAtUnixMs: 1, tool, category: "execute", principal: "p", transport: "t", workspaceIdentity: "w", generation: 1, operationId: "o", summary: [], sessionScope: null, subject: null, preview, ...over,
});
const open = (text: string, name = "a.txt", languageId = "plaintext"): PreviewSpec => ({ action: "open", label: "Open in Editor", name, languageId, text });

describe("languages come from the verified source", () => {
  it("maps a code cell's language, the host's shell family and a file's own name", () => {
    expect([languageForCode("py"), languageForCode("js"), languageForCode("ts"), languageForCode("rb")]).toEqual(["python", "javascript", "typescript", "plaintext"]);
    expect([languageForShell("posix"), languageForShell("cmd"), languageForShell("powershell"), languageForShell(undefined), languageForShell("fish")]).toEqual(["shellscript", "bat", "powershell", "plaintext", "plaintext"]);
    const files: [string, string][] = [["src/lib.rs", "rust"], ["a/b.JSON", "json"], ["README.md", "markdown"], ["x.patch", "diff"], ["run.ps1", "powershell"], ["Dockerfile", "dockerfile"], ["noext", "plaintext"], [".hidden", "plaintext"], ["a.unknownext", "plaintext"], ["dir.d\\f.py", "python"]];
    for (const [path, lang] of files) expect(languageForPath(path), path).toBe(lang);
  });

  it("shows the embedded engine as bash, whatever the platform shell is", () => {
    const plan = planPreviews(req("run_command", src("ls | wc -l", { engine: "embedded" })), undefined, { shell: { family: "cmd", name: "cmd.exe" } });
    expect(plan.specs[0]).toMatchObject({ languageId: "shellscript", name: "run_command.sh" });
    expect(plan.exact?.languageId).toBe("shellscript");
    expect(plan.facts.find((f) => f.label === "Shell")?.value).toMatch(/Embedded bash engine/);
  });

  it("says when a command runs wherever its session is", () => {
    const directory = (over: Partial<PreviewSource>): string | undefined => planPreviews(req("run_command", src("ls", over)), undefined, undefined).facts.find((f) => f.label === "Directory")?.value;
    expect(directory({ cwd: "", inSession: true })).toMatch(/session's current directory/);
    expect(directory({ cwd: "" })).toBe("(workspace root)");
    expect(directory({ cwd: "pkg" })).toBe("pkg");
  });

  it("names the isolated copy and the chosen folder of an experiment, and nothing the gateway did not send", () => {
    const facts = (over: Partial<PreviewSource>) => Object.fromEntries(planPreviews(req("experiment_prepare", src("cargo bench", over)), undefined, { roots: ["app", "lib"] }).facts.map((f) => [f.label, f.value]));
    // As the gateway sends it, through the parser of the request.
    const sent = parseRequest({ ...req("experiment_prepare", null), preview: { ...src("cargo bench"), root: 1, isolated: true, shell: "embedded bash engine (bundled; not a sandbox)" } });
    expect(sent.preview).toMatchObject({ root: 1, isolated: true, engine: "embedded" });
    expect(facts(sent.preview ?? {})).toMatchObject({ "Directory": "(an isolated copy of the workspace folder)", "Workspace folder": "lib (1)" });
    expect(Object.keys(facts({}))).toEqual(["Shell"]);
  });

  it("never guesses a shell from the platform: an unreported shell is plain text", () => {
    const plan = planPreviews(req("run_command", src("echo hi", { cwd: "" })), undefined, undefined);
    expect(plan.specs[0]?.languageId).toBe("plaintext");
    expect(plan.facts.find((f) => f.label === "Shell")?.value).toMatch(/not reported/);
    const win = planPreviews(req("run_command", src("dir")), undefined, { shell: { family: "cmd", name: "cmd.exe" } });
    expect(win.specs[0]).toMatchObject({ languageId: "bat", name: "run_command.bat" });
    expect(win.exact?.languageId).toBe("bat");
  });
});

describe("planPreviews", () => {
  it("builds the exact subject for every kind", () => {
    const file = planPreviews(req("write_file", src("fn main() {}\n", { kind: "file", path: "src/main.rs", overwrite: true })), undefined, undefined);
    expect(file.exact).toMatchObject({ text: "fn main() {}\n", languageId: "rust" });
    expect(file.specs[0]).toMatchObject({ languageId: "rust", name: "main.rs", text: "fn main() {}\n" });
    const code = planPreviews(req("execute", src("1+1", { kind: "code", language: "ts", runtime: "bun" })), undefined, undefined);
    expect(code.specs[0]?.languageId).toBe("typescript");
    expect(code.facts.find((f) => f.label === "Runtime")?.value).toBe("Bun (TypeScript)");
    const py = planPreviews(req("execute", src("print(1)", { kind: "code", language: "py", runtime: "python" })), undefined, undefined);
    expect([py.specs[0]?.languageId, py.facts[0]?.value]).toEqual(["python", "Python"]);
    expect(planPreviews(req("edit_file", src("{}", { kind: "json" })), undefined, undefined).specs[0]?.languageId).toBe("json");
    expect(planPreviews(req("experiment_run", src("--- a", { kind: "patch" })), undefined, undefined).specs[0]?.languageId).toBe("diff");
  });

  it("refuses to approve a summary: a required subject that is missing or incomplete refuses", () => {
    expect(planPreviews(req("run_command", null), undefined, undefined).refusal).toMatch(/exact run_command/);
    expect(planPreviews(req("execute", null), undefined, undefined).refusal).toBeDefined();
    const big = planPreviews(req("write_file", { kind: "file", complete: false, bytes: 300 * 1024, sha256: sha("x") }), undefined, undefined);
    expect(big.refusal).toMatch(/300 KiB/);
    expect(big.specs).toEqual([]);
    expect(planPreviews(req("browser_click", null), undefined, undefined).refusal).toBeUndefined();
  });

  it("offers the whole patch of a proposal plus one diff per file, numbered by position", () => {
    const plan = planPreviews(req("edit_apply", null), { kind: "proposal", id: "p1", text: "--- a\n+++ a" }, { files: [{ path: "a.ts", root: 0, before: "1", after: "2" }, { path: "pkg/b.py", root: 1, before: "x", after: "y" }] });
    expect(plan.specs.map((s) => [s.action, s.languageId])).toEqual([["open", "diff"], ["diff", "typescript"], ["diff", "python"]]);
    expect(plan.specs[2]).toMatchObject({ before: "x", after: "y", name: "b.py" });
    expect(plan.specs[1]?.label).toBe("Open Diff 1/2: a.ts");
  });

  it("says exactly what a commit plan lacks instead of implying completeness", () => {
    const plan = planPreviews(req("git_commit_apply", null), { kind: "plan", id: "pl", text: "1. msg" }, undefined);
    expect(plan.specs).toHaveLength(1);
    expect(plan.specs[0]?.languageId).toBe("markdown");
    expect(plan.notes.join(" ")).toMatch(/file contents are not part of it/);
  });

  it("explains why per-file documents are missing when the host says so", () => {
    const plan = planPreviews(req("edit_apply", null), { kind: "proposal", id: "p1", text: "d" }, { filesNote: "changed since" });
    expect(plan.specs).toHaveLength(1);
    expect(plan.notes).toEqual(["changed since"]);
  });
});

describe("parseHostPreview", () => {
  it("keeps only well-formed answers", () => {
    expect(parseHostPreview({ shell: { family: "cmd", name: "cmd.exe" } })).toEqual({ shell: { family: "cmd", name: "cmd.exe" } });
    expect(parseHostPreview({ shell: { family: "fish", name: "fish" } })).toEqual({});
    expect(parseHostPreview({ shell: { family: "posix", name: "" } })).toEqual({});
    expect(parseHostPreview(null)).toEqual({});
    expect(parseHostPreview("x")).toEqual({});
    expect(parseHostPreview({ files: [{ path: "a", root: 0, before: "x", after: "y" }] }).files).toHaveLength(1);
    expect(parseHostPreview({ files: [{ path: "a", root: 0, before: "x", after: "y" }, { path: "b", root: "0", before: "", after: "" }] }).files).toBeUndefined(); // one bad file voids the set
  });
});

describe("SnapshotRegistry", () => {
  it("serves only live snapshots, by opaque id, with content-free paths", () => {
    const r = new SnapshotRegistry();
    const link = r.add("o1", open("SECRET command text", "run_command.sh", "shellscript"))!;
    const t = r.item("o1", link.previewId);
    expect(t?.action).toBe("open");
    const id = t?.action === "open" ? t.snapshot : "";
    expect(r.text(id)).toBe("SECRET command text");
    const path = r.pathOf(id)!;
    expect(path).toMatch(/^\/[0-9a-f]{32}\/run_command\.sh$/);
    expect(path + link.previewId).not.toContain("SECRET");
    expect(snapshotIdOf(path)).toBe(id);
    expect(snapshotIdOf("/../etc/passwd")).toBeUndefined();
    expect(snapshotIdOf(`/${id}/a/b`)).toBeUndefined();
  });

  it("authorises an item only for its own request", () => {
    const r = new SnapshotRegistry();
    const link = r.add("o1", open("a"))!;
    expect(r.item("o2", link.previewId)).toBeUndefined();
    expect(r.item("o1", "0".repeat(32))).toBeUndefined();
  });

  it("revokes everything of a request at once, tells listeners, and never serves it again", () => {
    const r = new SnapshotRegistry();
    const link = r.add("o1", { action: "diff", label: "d", name: "a.rs", languageId: "rust", before: "old", after: "new" })!;
    const other = r.add("o2", open("keep"))!;
    const seen: string[] = [];
    r.onDidRevoke((ids) => seen.push(...ids.map((i) => i.name)));
    const t = r.item("o1", link.previewId);
    const ids = t?.action === "diff" ? [t.before, t.after] : [];
    expect(ids.map((i) => r.text(i))).toEqual(["old", "new"]);
    expect(r.info(ids[1]!)).toMatchObject({ sha256: sha("new"), bytes: 3 });
    r.revoke("o1");
    r.revoke("o1");
    expect(ids.map((i) => r.text(i))).toEqual([undefined, undefined]);
    expect(r.item("o1", link.previewId)).toBeUndefined();
    expect(seen.sort()).toEqual(["a.rs", "before-a.rs"]);
    expect(r.pathOf(ids[0]!)).toBeDefined(); // the document can still say it expired
    expect(r.item("o2", other.previewId)).toBeDefined();
    r.clear();
    expect(r.size).toBe(0);
    expect(r.item("o2", other.previewId)).toBeUndefined();
  });

  it("keeps a request inside its byte budget without losing what already fit", () => {
    const r = new SnapshotRegistry();
    const first = r.add("o", open("x".repeat(MAX_OWNER_BYTES - 10)));
    expect(first).toBeDefined();
    expect(r.add("o", open("y".repeat(100)))).toBeUndefined();
    expect(r.add("o", { action: "diff", label: "d", name: "n.txt", languageId: "plaintext", before: "a".repeat(5), after: "b".repeat(50) })).toBeUndefined();
    expect(r.size).toBe(1);
    expect(r.add("o", open("z".repeat(5)))).toBeDefined(); // the failed diff left no half-registered bytes behind
    expect(r.add("other", open("y".repeat(100)))).toBeDefined(); // budgets are per request
  });

  it("counts what is kept correctly after a diff that did not fit", () => {
    const r = new SnapshotRegistry();
    expect(r.add("o", open("x".repeat(MAX_OWNER_BYTES - 100)))).toBeDefined();
    expect(r.add("o", { action: "diff", label: "d", name: "n.txt", languageId: "plaintext", before: "a".repeat(80), after: "b".repeat(80) })).toBeUndefined();
    expect(r.size).toBe(1);
    expect(r.add("o", open("y".repeat(101)))).toBeUndefined();
    expect(r.add("o", open("y".repeat(100)))).toBeDefined();
  });
});

describe("PreviewGate", () => {
  const setup = (live = () => true) => {
    const r = new SnapshotRegistry();
    const link = r.add("o1", open("a"))!;
    const gate = new PreviewGate("o1", r, live);
    const panel = {};
    gate.bind(panel);
    return { r, link, gate, panel };
  };
  const msg = (previewId: unknown): unknown => ({ type: "openPreview", previewId });

  it("accepts exactly one shape from the bound page for a preview it was given", () => {
    const { link, gate, panel } = setup();
    expect(gate.accept(panel, msg(link.previewId))?.previewId).toBe(link.previewId);
    expect(gate.accept({}, msg(link.previewId))).toBeUndefined();
    for (const bad of [null, "x", [], {}, { type: "openPreview" }, { previewId: link.previewId }, { type: "decide", previewId: link.previewId }, { type: "openPreview", previewId: link.previewId, uri: "file:///etc/passwd" }, msg(7), msg("short"), msg(link.previewId.toUpperCase()), msg(`${link.previewId}\n`)]) expect(gate.accept(panel, bad), JSON.stringify(bad)).toBeUndefined();
  });

  it("accepts nothing before it is bound, after it is closed, or once the request is not live", () => {
    const r = new SnapshotRegistry();
    const link = r.add("o1", open("a"))!;
    const unbound = new PreviewGate("o1", r, () => true);
    expect(unbound.accept({}, msg(link.previewId))).toBeUndefined();
    const s = setup();
    s.gate.close();
    expect(s.gate.accept(s.panel, msg(s.link.previewId))).toBeUndefined();
    let live = true;
    const t = setup(() => live);
    live = false;
    expect(t.gate.accept(t.panel, msg(t.link.previewId))).toBeUndefined();
  });

  it("does not resolve another request's preview, nor a revoked one", () => {
    const s = setup();
    const foreign = s.r.add("o2", open("b"))!;
    expect(s.gate.accept(s.panel, msg(foreign.previewId))).toBeUndefined();
    s.r.revoke("o1");
    expect(s.gate.accept(s.panel, msg(s.link.previewId))).toBeUndefined();
  });
});

describe("names", () => {
  it("are safe in a URI and say what the document is", () => {
    expect(safeName("run_command", "shellscript")).toBe("run_command.sh");
    expect(safeName("../../etc/pass wd", "plaintext")).toBe("_.._etc_pass_wd.txt");
    expect(safeName("a", "diff", "weird name?.rs")).toBe("weird_name_.rs");
    expect(safeName("", "python")).toBe("preview.py");
    expect(safeName("x".repeat(200), "json").length).toBeLessThanOrEqual(53);
  });
});
