// Bundled by test/assets-process.test.ts and run as a real child process.
//   install <root> <port> <smokeLog>   ensure("bun") against the loopback fixture bridge, print the executable path
//   hold <root>                         take the bun lock, print "locked", then wait to be killed
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { acquireLock } from "../../src/workspace/assets/lock.js";
import { AssetError, createAssetManager } from "../../src/workspace/assets/index.js";
import type { Transport } from "../../src/workspace/assets/net.js";

const [mode, root, port, smokeLog] = process.argv.slice(2) as [string, string, string, string];

/** Sends every request to the parent's loopback bridge, which plays github.com / api.github.com / the CDN. */
const bridge = (p: string): Transport => async (req) => {
  const u = new URL(req.url);
  const res = await fetch(`http://127.0.0.1:${p}/${u.hostname}${u.pathname}${u.search}`, { redirect: "manual", signal: req.signal, headers: req.headers });
  return { status: res.status, headers: res.headers, body: res.body as unknown as AsyncIterable<Uint8Array> | null };
};

async function main(): Promise<void> {
  if (mode === "hold") {
    mkdirSync(path.join(root, "bun"), { recursive: true });
    const lock = await acquireLock(path.join(root, "bun", ".lock"), { signal: new AbortController().signal, timeoutMs: 10_000 });
    process.stdout.write("locked\n");
    setInterval(() => undefined, 1000);
    void lock;
    return;
  }
  const m = createAssetManager({
    root,
    transport: bridge(port),
    host: () => ({ platform: "linux", arch: "x64", glibc: true, avx2: true }),
    smokeTests: {
      bun: async ({ executable }) => {
        appendFileSync(smokeLog, `${process.pid}\n`);
        if (!readFileSync(executable).toString().startsWith("CODEMCP-FIXTURE-OK")) throw new AssetError("smoke_failed", "bad");
      },
    },
    retry: { attempts: 2, baseMs: 1, maxMs: 2, sleep: async () => undefined, random: () => 0 },
    lockTimeoutMs: 60_000,
  });
  const h = await m.ensure("bun");
  process.stdout.write(`${JSON.stringify({ path: h.path, version: h.version })}\n`);
  m.dispose();
}

main().catch((e: unknown) => {
  process.stderr.write(`${e instanceof AssetError ? e.code : String(e)}\n`);
  process.exit(1);
});
