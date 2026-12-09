// Real child processes: exit codes, timeouts, cancellation and output limits are what is being proven.
import { describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { runCommand } from "../src/workspace/runner.js";

const node = (code: string): string => `"${process.execPath}" -e "${code.replace(/"/g, '\\"')}"`;
const base = { cwd: tmpdir(), timeoutMs: 20_000, signal: new AbortController().signal };

describe("runCommand", () => {
  it("masks a secret that the program writes in two pieces, in the live output and in the result", async () => {
    const seen: string[] = [];
    const prog = "process.stdout.write('start sk-abcdefghijkl'); setTimeout(() => process.stdout.write('mnopqrstuvwx end\\nnext\\n'), 150)";
    const r = await runCommand({ ...base, command: node(prog), onData: (c) => seen.push(c) });
    const live = seen.join("");
    expect(live).not.toContain("abcdefghijkl");
    expect(live).not.toContain("mnopqrstuvwx");
    expect(live).toContain("start ***");
    expect(live).toContain("next");
    expect(r.output).not.toContain("mnopqrstuvwx");
  });

  it("reports the real exit code and captured output", async () => {
    const ok = await runCommand({ ...base, command: node("console.log('out'); console.error('err')") });
    expect(ok).toMatchObject({ exitCode: 0, timedOut: false, truncated: false });
    expect(ok.output).toContain("out");
    expect(ok.output).toContain("err");
    const bad = await runCommand({ ...base, command: node("process.exit(7)") });
    expect(bad.exitCode).toBe(7);
  });

  it("times out, kills the whole process tree and says so", async () => {
    const marker = `${tmpdir()}/cm-tree-${process.pid}-${Date.now()}`;
    const grandchild = `require('child_process').spawn(process.execPath,['-e','setInterval(()=>require(\\'fs\\').writeFileSync(${JSON.stringify(marker)},String(Date.now())),50)'],{stdio:'ignore'});setInterval(()=>{},1000)`;
    const r = await runCommand({ ...base, timeoutMs: 800, command: `"${process.execPath}" -e "${grandchild.replace(/"/g, '\\"')}"` });
    expect(r.timedOut).toBe(true);
    await new Promise((res) => setTimeout(res, 600));
    const fs = await import("node:fs");
    const first = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "";
    await new Promise((res) => setTimeout(res, 400));
    const second = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "";
    expect(second, "grandchild kept running after the tree kill").toBe(first);
    fs.rmSync(marker, { force: true });
  }, 30_000);

  it("cancellation kills the command and rejects as Cancelled (never a success)", async () => {
    const ac = new AbortController();
    const p = runCommand({ ...base, signal: ac.signal, command: node("setInterval(()=>{},1000)") });
    setTimeout(() => ac.abort(), 300);
    await expect(p).rejects.toMatchObject({ code: "Cancelled" });
    await expect(runCommand({ ...base, signal: ac.signal, command: node("1") })).rejects.toMatchObject({ code: "Cancelled" });
  });

  it("bounds a flood of output, keeping head and tail", async () => {
    const r = await runCommand({ ...base, command: node("for(let i=0;i<40000;i++)console.log('line '+i+' '+'x'.repeat(40)); console.log('THE-END')") });
    expect(r.truncated).toBe(true);
    expect(r.totalBytes).toBeGreaterThan(1_500_000);
    expect(r.output.length).toBeLessThan(300 * 1024);
    expect(r.output).toContain("line 0 ");
    expect(r.output).toContain("THE-END");
    expect(r.output).toContain("bytes omitted");
  }, 30_000);

  it("never hands credentials to the command and masks secrets in output", async () => {
    const env = { ...process.env, OPENAI_API_KEY: "sk-live-1234567890abcdef", MY_SECRET_VALUE: "supersecretvalue99" } as NodeJS.ProcessEnv;
    const r = await runCommand({ ...base, env, command: node("console.log('key=' + (process.env.OPENAI_API_KEY ?? 'unset')); console.log('printed sk-abcdefghijklmnopqrstuv')") });
    expect(r.output).toContain("key=unset");
    expect(r.output).not.toContain("sk-abcdefghijklmnopqrstuv");
  });

  it("does not pass variables loaded from another project's .env file", async () => {
    // Variables a tool such as dotenv put into the extension host for project A must not reach a command run for project B.
    const foreign = { DATABASE_URL: "postgres://a/db", NEXT_PUBLIC_API: "https://a.example", PROJECT_A_FLAG: "1", NODE_OPTIONS: "--inspect" };
    const env = { ...process.env, ...foreign } as NodeJS.ProcessEnv;
    const names = Object.keys(foreign).map((k) => JSON.stringify(k)).join(",");
    const r = await runCommand({ ...base, env, command: node(`console.log('seen=' + [${names.replace(/"/g, "'")}].filter((k) => k in process.env).join(','))`) });
    expect(r.output).toContain("seen=");
    expect(r.output).not.toMatch(/seen=\S/);
  });

  it("streams masked chunks to the terminal as they arrive", async () => {
    const chunks: string[] = [];
    await runCommand({ ...base, command: node("console.log('Bearer abcdefghijklmnopqrstuvwxyz'); console.log('done')"), onData: (c) => chunks.push(c) });
    const all = chunks.join("");
    expect(all).toContain("done");
    expect(all).not.toContain("abcdefghijklmnopqrstuvwxyz");
  });
});
