// MCP client → real gateway binary (target/debug) → real UI-side coordination → real WorkspaceHost → real files, Git and
// shell, in a multi-root workspace whose folders are clones of each other (and one nested in another). Substituted: the
// VS Code command transport, the editor, and the person who answers approvals.
const PAIR = "0123456789abcdef".repeat(4);
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, ProtocolError, encodeEnvelope, makeRequest, parseEnvelope, type BuildIdentity, type ErrorCode, type WorkspaceRoot } from "@codemcp/protocol";
import { Coordination } from "../../extensions/codemcp/src/ui/coordination.js";
import { resolveStateDir } from "../../extensions/codemcp/src/ui/endpoint.js";
import { GatewaySupervisor } from "../../extensions/codemcp/src/ui/supervisor.js";
import { nodeFileAccess } from "../../extensions/codemcp/src/workspace/files-node.js";
import { WorkspaceHost } from "../../extensions/codemcp/src/workspace/host.js";
import { loadNative } from "../../extensions/codemcp/src/workspace/native.js";
import { fakeEditor } from "../../extensions/codemcp/test/support/fake-editor.js";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });

const here = dirname(fileURLToPath(import.meta.url));
const extension = resolve(here, "../../extensions/codemcp");
const BIN = resolve(here, "../../target/debug", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");
const ID: BuildIdentity = { componentVersion: (JSON.parse(readFileSync(resolve(here, "../../package.json"), "utf8")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION };
const native = loadNative(extension, join(tmpdir(), "cm-mr-e2e-native-stage"), ID, { load: (f) => createRequire(import.meta.url)(f) as unknown, platform: process.platform, arch: process.arch });
// Real timers: the gateway is another process, so fake time cannot drive what is polled here.
const sleep = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms));

beforeAll(() => {
  if (!existsSync(BIN)) throw new Error("gateway binary missing: run `cargo build -p codemcp-gateway`");
});

async function until(f: () => boolean | Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await f()) return; await sleep(25); }
  throw new Error(`timed out waiting for ${what}`);
}

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" });
const read = (dir: string, rel = "a.txt"): string => readFileSync(join(dir, rel), "utf8");

interface Prompt { approvalId: string; fingerprint: string; summary: unknown }
interface Result { isError: boolean; text: string; sc: Record<string, any> } // eslint-disable-line @typescript-eslint/no-explicit-any
interface Info { roots: { name: string; index: number; id: string }[]; rootTopology: string; generation: number }

/** `app` and `back` are byte-identical clones (same history); `pkg` is `app/pkg`, a root nested in another root. */
async function workspace() {
  const base = mkdtempSync(join(tmpdir(), "cm-mr-e2e-"));
  cleanup.push(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const app = join(base, "app");
  const back = join(base, "back");
  const pkg = join(app, "pkg");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(app, "a.txt"), "needle one\n");
  writeFileSync(join(pkg, "a.txt"), "needle one\n");
  for (const d of [app, pkg]) writeFileSync(join(d, "n.ts"), "const needle = 1;\n");
  git(app, "init", "-q", "-b", "main");
  // No auto maintenance: it runs detached after a commit (not on Windows) and removes objects/maintenance.lock under cpSync.
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@t"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"], ["maintenance.auto", "false"]]) git(app, "config", k!, v!);
  git(app, "add", "-A");
  git(app, "commit", "-q", "-m", "init");
  cpSync(app, back, { recursive: true });

  const state = join(base, "state");
  mkdirSync(state);
  const env: NodeJS.ProcessEnv = { ...process.env, CODEMCP_STATE_DIR: state, CODEMCP_LOCAL_HTTP: "1", CODEMCP_MCP_MODE: "direct", CODEMCP_TRANSFER_DEADLINE_MS: "800" };

  /** The folder list as each half sees it: they differ only between a change in VS Code and the gateway hearing of it. */
  let hostDirs = [app, back, pkg];
  let uiDirs = [...hostDirs];
  const roots = (): WorkspaceRoot[] => hostDirs.map((d, index) => ({ name: basename(d), uri: pathToFileURL(d).toString(), scheme: "file", authority: "", index }));
  const open = new Map<string, { text: string; dirty: boolean; version: number }>();
  const host = new WorkspaceHost({
    identity: ID, native: { state: native.state, api: native.api }, now: () => Date.now(), files: nodeFileAccess(open), editor: fakeEditor(open), memory: () => undefined, agents: { open: () => undefined, fenceAll: () => undefined }, home: undefined, shellWorker: BIN,
    facts: { remoteName: null, platform: process.platform, arch: process.arch, isTrusted: () => true, workspaceFolderCount: () => hostDirs.length, workspaceRoots: roots },
  });
  const id = "win-mr";
  const callHost = async (method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const r = parseEnvelope((await host.handle(encodeEnvelope(makeRequest(`b-${Math.random().toString(36).slice(2)}`, method, payload, { proof: PAIR, windowInstanceId: id })))).frame);
    if (r.error) throw new ProtocolError(r.error.code as ErrorCode, r.error.message);
    return r.payload;
  };
  await host.handle(encodeEnvelope(makeRequest("hello", "hello", {}, { proof: PAIR, windowInstanceId: id })));
  cleanup.push(async () => { await host.unbind(); });

  const prompts: Prompt[] = [];
  const person: { answer: (p: Prompt) => Promise<"allowOnce" | "allowSession" | "deny"> } = { answer: () => Promise.resolve("allowOnce") };
  const co = new Coordination({
    windowInstanceId: id, editor: "test", environment: () => "local", label: () => "mr",
    folders: () => uiDirs.map((d) => ({ scheme: "file", authority: "", path: decodeURIComponent(pathToFileURL(d).pathname) })),
    bridgeCall: (m, p) => callHost(m, p),
    approve: async (p) => {
      const prompt = p as Prompt;
      prompts.push(prompt);
      return { approvalId: prompt.approvalId, fingerprint: prompt.fingerprint, decision: await person.answer(prompt) };
    },
    log: () => undefined,
  });
  const sup = new GatewaySupervisor({ stateDir: () => resolveStateDir(BIN, env), gatewayBinary: BIN, identity: ID, windowInstanceId: id, editor: "test", env, sleep: (ms) => sleep(Math.min(ms, 60)) });
  let attached: Promise<void> | undefined;
  sup.onAttached((c) => { attached = co.attach(c, c.helloInfo.snapshot); });
  await sup.start();
  cleanup.push(() => sup.stop());
  // The gateway handles requests concurrently: activate only after attach has registered the window.
  await attached;
  await co.setHostConnected(true);
  await until(() => co.view().state !== "unknown", "initial snapshot");
  await co.activate();
  await until(() => co.view().role === "holder", "the lease");

  const ep = JSON.parse(readFileSync(join(state, "mcp-endpoint.json"), "utf8")) as { url: string; token: string };
  const client = new Client({ name: "mr-e2e", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(ep.url), { requestInit: { headers: { authorization: `Bearer ${ep.token}` } } }));
  cleanup.push(() => client.close());

  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Result> => {
    const r = await client.callTool({ name, arguments: args });
    const content = r.content as { text?: string }[]; // the SDK types content loosely
    return { isError: r.isError === true, text: content.map((c) => c.text ?? "").join("\n"), sc: (r.structuredContent ?? {}) as Result["sc"] };
  };
  const ok = async (name: string, args: Record<string, unknown> = {}): Promise<Result> => {
    const r = await call(name, args);
    expect(r.isError, `${name}: ${r.text}`).toBe(false);
    return r;
  };
  const info = async (): Promise<Info> => (await ok("workspace_info")).sc as unknown as Info;

  /** The folders VS Code now lists, told to both halves; resolves once calls run against the new list. */
  const folders = async (dirs: string[]): Promise<Info> => {
    const before = (await info()).rootTopology;
    hostDirs = dirs;
    uiDirs = [...dirs];
    host.foldersChanged();
    await co.update();
    let now: Info | undefined;
    await until(async () => {
      if (co.view().role !== "holder") await co.activate().catch(() => undefined);
      const r = await call("workspace_info");
      if (r.isError || r.sc["rootTopology"] === before) return false;
      now = r.sc as unknown as Info;
      return true;
    }, "the gateway to follow the folder change");
    return now!;
  };
  /** VS Code has changed the list, but the gateway has not heard of it yet. */
  const reorderHostOnly = (dirs: string[]): void => { hostDirs = dirs; host.foldersChanged(); };

  const first = await info();
  const [A, B, C] = first.roots.map((r) => r.id) as [string, string, string];
  return { base, app, back, pkg, first, ids: { A, B, C }, call, ok, info, folders, reorderHostOnly, prompts, person };
}

const idsByName = (i: Info): Record<string, string> => Object.fromEntries(i.roots.map((r) => [r.name, r.id]));

describe("multi-root workspace through the real gateway and host", () => {
  it("reads, writes, searches and runs Git in exactly the folder a rootId names, including a nested root", async () => {
    const w = await workspace();
    expect(new Set([w.ids.A, w.ids.B, w.ids.C]).size).toBe(3);
    expect(w.first.roots.map((r) => r.name)).toEqual(["app", "back", "pkg"]);

    await w.ok("write_file", { path: "only.txt", content: "B\n", rootId: w.ids.B });
    expect(read(w.back, "only.txt")).toBe("B\n");
    expect(existsSync(join(w.app, "only.txt"))).toBe(false);
    expect(existsSync(join(w.pkg, "only.txt"))).toBe(false);

    await w.ok("write_file", { path: "nested.txt", content: "C\n", rootId: w.ids.C });
    expect(read(w.pkg, "nested.txt")).toBe("C\n");
    expect(existsSync(join(w.app, "nested.txt"))).toBe(false);

    expect((await w.ok("read_file", { path: "only.txt", rootId: w.ids.B })).text).toBe("B\n");
    expect((await w.call("read_file", { path: "only.txt", rootId: w.ids.A })).isError).toBe(true);
    expect((await w.ok("read_file", { path: "nested.txt", rootId: w.ids.C })).text).toBe("C\n");

    await w.ok("write_file", { path: "a.txt", content: "needle two\n", rootId: w.ids.B, overwrite: true });
    const inB = await w.ok("search_text", { query: "needle", rootId: w.ids.B });
    expect(inB.text).toContain("needle two");
    const inA = await w.ok("search_text", { query: "needle two", rootId: w.ids.A });
    expect(inA.text).not.toContain("a.txt:");

    const statusB = await w.ok("git_status", { rootId: w.ids.B });
    const statusA = await w.ok("git_status", { rootId: w.ids.A });
    expect(statusB.text).toContain("only.txt");
    expect(statusA.text).not.toContain("only.txt");
    expect((await w.ok("git_diff", { rootId: w.ids.B })).text).toContain("+needle two");
    expect((await w.ok("git_diff", { rootId: w.ids.A })).text).not.toContain("+needle two");
  });

  it("refuses an effect that names no folder, or names one by an index from another folder list", async () => {
    const w = await workspace();
    for (const args of [{ path: "x.txt", content: "x" }, { path: "x.txt", content: "x", root: 1 }]) {
      const r = await w.call("write_file", args);
      expect(r.isError).toBe(true);
      expect(r.text).toContain("several roots");
    }
    const run = await w.call("run_command", { command: "echo x > x.txt" });
    expect(run.isError).toBe(true);
    expect(w.prompts).toEqual([]);

    await w.ok("write_file", { path: "fenced.txt", content: "1", root: 1, rootTopology: w.first.rootTopology });
    expect(read(w.back, "fenced.txt")).toBe("1");

    await w.folders([w.app, w.pkg, w.back]);
    const stale = await w.call("write_file", { path: "x.txt", content: "x", root: 1, rootTopology: w.first.rootTopology });
    expect(stale.isError).toBe(true);
    expect(stale.sc["error"]?.code).toBe("WorkspaceChanged");
    for (const d of [w.app, w.back, w.pkg]) expect(existsSync(join(d, "x.txt"))).toBe(false);
  });

  it("keeps root ids through a reorder, and the topology token names the order", async () => {
    const w = await workspace();
    const swapped = await w.folders([w.app, w.pkg, w.back]);
    expect(idsByName(swapped)).toEqual(idsByName(w.first));
    expect(swapped.roots.map((r) => r.name)).toEqual(["app", "pkg", "back"]);
    expect(swapped.rootTopology).not.toBe(w.first.rootTopology);
    await w.ok("write_file", { path: "after.txt", content: "B", rootId: w.ids.B });
    expect(read(w.back, "after.txt")).toBe("B");

    const restored = await w.folders([w.app, w.back, w.pkg]);
    expect(restored.rootTopology).toBe(w.first.rootTopology);
    expect(idsByName(restored)).toEqual(idsByName(w.first));
  });

  it("a removed or replaced folder's id is refused and never lands on the folder now at its index", async () => {
    const w = await workspace();
    const other = join(w.base, "other", "back"); // same name and content, another folder
    cpSync(w.back, other, { recursive: true });
    const replaced = await w.folders([w.app, other, w.pkg]);
    expect(replaced.roots[1]!.id).not.toBe(w.ids.B);
    for (const args of [{ path: "x.txt", content: "x", rootId: w.ids.B }, { path: "x.txt", content: "x", root: 1, rootTopology: w.first.rootTopology }]) {
      const r = await w.call("write_file", args);
      expect(r.isError).toBe(true);
      expect(r.sc["error"]?.code).toBe("WorkspaceChanged");
    }
    expect((await w.call("read_file", { path: "a.txt", rootId: w.ids.B })).isError).toBe(true);

    await w.folders([w.app, w.pkg]);
    const gone = await w.call("write_file", { path: "x.txt", content: "x", rootId: w.ids.B });
    expect(gone.sc["error"]?.code).toBe("WorkspaceChanged");
    for (const d of [w.app, w.back, other, w.pkg]) expect(existsSync(join(d, "x.txt"))).toBe(false);
  });

  it("a reorder ends a call that waits for approval; nothing is written anywhere", async () => {
    const w = await workspace();
    let release!: (d: "allowOnce") => void;
    const held = new Promise<"allowOnce">((r) => { release = r; });
    w.person.answer = () => held;
    const pending = w.call("write_file", { path: "late.txt", content: "x", rootId: w.ids.B });
    await until(() => w.prompts.length === 1, "the prompt");
    expect(String(w.prompts[0]!.summary)).toContain("Root: back (1)");

    w.person.answer = () => Promise.resolve("allowOnce");
    await w.folders([w.app, w.pkg, w.back]);
    release("allowOnce"); // the person answers the old prompt after the reorder
    const ended = await pending;
    expect(ended.isError, ended.text).toBe(true);
    for (const d of [w.app, w.back, w.pkg]) expect(existsSync(join(d, "late.txt"))).toBe(false);
  });

  it("a session grant stays with its folder when another folder takes over its index", async () => {
    const w = await workspace();
    w.person.answer = () => Promise.resolve("allowSession");
    await w.ok("write_file", { path: "g.txt", content: "1", rootId: w.ids.B });
    await w.ok("write_file", { path: "g.txt", content: "2", rootId: w.ids.B, overwrite: true });
    expect(w.prompts).toHaveLength(1);

    await w.folders([w.app, w.pkg, w.back]);
    w.person.answer = () => Promise.resolve("deny");
    const other = await w.call("write_file", { path: "g.txt", content: "3", rootId: w.ids.C });
    expect(other.isError).toBe(true);
    expect(w.prompts).toHaveLength(2);
    expect(existsSync(join(w.pkg, "g.txt"))).toBe(false);
    expect(read(w.back, "g.txt")).toBe("2");
  });

  it("a proposal, draft, commit plan and shell session made before a reorder never reach another folder", async () => {
    const w = await workspace();
    const head = (d: string): string => git(d, "rev-parse", "HEAD").trim();
    const appHead = head(w.app);

    const proposal = await w.ok("ast_rewrite", { pattern: "const needle = 1", replacement: "const needle = 2", path: "n.ts", rootId: w.ids.B });
    const proposalId = proposal.sc["proposalId"] as string;
    expect(proposalId).toBeTruthy();
    await w.ok("write_file", { path: "planned.ts", content: "B\n", rootId: w.ids.B });
    writeFileSync(join(w.app, "planned.ts"), "B\n"); // the same change sits in the clone
    const draft = await w.ok("git_draft", { rootId: w.ids.B, paths: ["planned.ts"] });
    const draftId = draft.sc["draftId"] as string;
    const plan = await w.ok("git_commit_plan", { rootId: w.ids.B, groups: [{ message: "fix: planned", files: [{ path: "planned.ts" }] }] });
    expect(plan.sc["valid"], plan.text).toBe(true);
    await w.ok("run_command", { command: "export MARK=fromB", shell: "embedded", session: "s", rootId: w.ids.B });

    await w.folders([w.app, w.pkg, w.back]);

    // `pkg` now has the index the records were made at. It must not see any of them.
    const inC = await w.ok("run_command", { command: "echo mark=$MARK; pwd", shell: "embedded", session: "s", rootId: w.ids.C });
    expect(inC.text).toContain("mark=\n");
    expect(inC.text).toMatch(/app[/\\]pkg/);

    // The first folder, hence the lease, is unchanged: the records are still alive and follow their folder.
    expect((await w.ok("run_command", { command: "echo mark=$MARK", shell: "embedded", session: "s", rootId: w.ids.B })).text).toContain("mark=fromB");
    await w.ok("edit_apply", { proposalId, save: true });
    expect(read(w.back, "n.ts")).toContain("const needle = 2");
    for (const d of [w.app, w.pkg]) expect(read(d, "n.ts")).toBe("const needle = 1;\n");
    writeFileSync(join(w.back, "n.ts"), "const needle = 1;\n");
    const drafted = await w.ok("git_commit_plan", { draftId, message: "feat: drafted" });
    expect(drafted.sc["valid"], drafted.text).toBe(true);

    // Now the records' folder is replaced by a clone with the same name, content and pending change.
    const other = join(w.base, "other", "back");
    cpSync(w.back, other, { recursive: true });
    const otherId = (await w.folders([w.app, w.pkg, other])).roots[2]!.id;
    for (const planId of [plan.sc["planId"], drafted.sc["planId"]]) expect((await w.call("git_commit_apply", { planId })).isError).toBe(true);
    expect((await w.call("git_commit_plan", { draftId, message: "feat: again" })).isError).toBe(true);
    expect((await w.ok("run_command", { command: "echo mark=$MARK", shell: "embedded", session: "s", rootId: otherId })).text).toContain("mark=\n");
    for (const d of [w.app, w.back, other]) {
      expect(head(d)).toBe(appHead);
      expect(git(d, "status", "--porcelain")).toContain("?? planned.ts");
    }
  });

  it("the host refuses a call admitted against a folder list it no longer has", async () => {
    const w = await workspace();
    w.reorderHostOnly([w.app, w.pkg, w.back]); // index 1 is now `pkg`, and the gateway still thinks it is `back`
    for (const args of [{ path: "x.txt", content: "x", rootId: w.ids.B }, { path: "x.txt", content: "x", root: 1, rootTopology: w.first.rootTopology }]) {
      const r = await w.call("write_file", args);
      expect(r.isError, r.text).toBe(true);
      expect(r.sc["error"]?.code).toBe("WorkspaceChanged");
    }
    expect((await w.call("read_file", { path: "a.txt", rootId: w.ids.B })).sc["error"]?.code).toBe("WorkspaceChanged");
    for (const d of [w.app, w.back, w.pkg]) expect(existsSync(join(d, "x.txt"))).toBe(false);
  });
});
