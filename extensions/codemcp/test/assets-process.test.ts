import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAssetManager } from "../src/workspace/assets/index.js";
import { fixtureSmoke, LINUX_GLIBC } from "./support/assets-env.js";
import { FakeGithub, GOOD_BINARY, makeRelease } from "./support/assets-fixture.js";

// ASM-07: several real processes (VS Code windows) provision the same asset against one storage directory.
const here = dirname(fileURLToPath(import.meta.url));
let dir: string;
let bundle: string;
let server: Server;
let port: number;
const gh = new FakeGithub();

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "cm-assets-proc-"));
  bundle = join(dir, "child.cjs");
  await build({ entryPoints: [resolve(here, "support", "assets-child.ts")], bundle: true, platform: "node", format: "cjs", outfile: bundle, logLevel: "silent" });
  gh.add(makeRelease("1.4.5", 1, ["bun-linux-x64", "bun-linux-x64-baseline"], Buffer.concat([GOOD_BINARY, Buffer.from("1.4.5")])));
  gh.behavior = { chunkSize: 64, beforeChunk: () => new Promise((r) => setTimeout(r, 15)) };
  server = createServer((req, res) => {
    const m = /^\/([^/]+)(\/[^?]*)(\?.*)?$/.exec(req.url ?? "");
    if (!m) { res.writeHead(400).end(); return; }
    const ctl = new AbortController();
    res.on("close", () => ctl.abort());
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
    gh.transport({ url: `https://${m[1]}${m[2]}${m[3] ?? ""}`, headers, signal: ctl.signal }).then(async (r) => {
      res.writeHead(r.status, (r.headers as unknown as { raw: Record<string, string> }).raw);
      if (r.body) for await (const c of r.body) res.write(c);
      res.end();
    }, () => res.destroy());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

const child = (args: string[]): { proc: ChildProcess; out: Promise<{ code: number | null; stdout: string; stderr: string }> } => {
  const proc = spawn(process.execPath, [bundle, ...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let stdout = "";
  let stderr = "";
  proc.stdout!.on("data", (d: Buffer) => { stdout += d.toString(); });
  proc.stderr!.on("data", (d: Buffer) => { stderr += d.toString(); });
  return { proc, out: new Promise((res) => proc.on("close", (code) => res({ code, stdout, stderr }))) };
};

describe("cross-process provisioning (ASM-07)", () => {
  it("four processes starting together download and smoke-test once and agree on the executable", async () => {
    const root = join(dir, "shared", "assets");
    const log = join(dir, "smoke.log");
    writeFileSync(log, "");
    const before = gh.count("/download/");
    const runs = await Promise.all(Array.from({ length: 4 }, () => child(["install", root, String(port), log]).out));
    for (const r of runs) expect(r, r.stderr).toMatchObject({ code: 0 });
    const paths = new Set(runs.map((r) => (JSON.parse(r.stdout.trim()) as { path: string }).path));
    expect(paths.size).toBe(1);
    expect(gh.count("/download/") - before).toBe(1);
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
    expect(readFileSync([...paths][0]!).toString().startsWith("CODEMCP-FIXTURE-OK")).toBe(true);
  }, 60_000);

  it("never displaces a live lock holder, and breaks the lock once its owner process is dead", async () => {
    const root = join(dir, "locked", "assets");
    const holder = child(["hold", root]);
    await new Promise<void>((resolveReady, reject) => {
      holder.proc.stdout!.on("data", (d: Buffer) => { if (d.toString().includes("locked")) resolveReady(); });
      holder.proc.on("close", () => reject(new Error("holder exited early")));
    });
    const mgr = createAssetManager({ root, transport: gh.transport, host: () => LINUX_GLIBC, smokeTests: { bun: fixtureSmoke }, lockTimeoutMs: 400 });
    await expect(mgr.ensure("bun")).rejects.toMatchObject({ code: "busy" });
    expect(existsSync(join(root, "bun", ".lock"))).toBe(true);
    holder.proc.kill("SIGKILL");
    await holder.out;
    const patient = createAssetManager({ root, transport: gh.transport, host: () => LINUX_GLIBC, smokeTests: { bun: fixtureSmoke }, lockTimeoutMs: 10_000 });
    await expect(patient.ensure("bun")).resolves.toMatchObject({ version: "1.4.5" });
    mgr.dispose();
    patient.dispose();
  }, 60_000);
});
