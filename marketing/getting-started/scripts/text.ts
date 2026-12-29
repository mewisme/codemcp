/**
 * Looks at the text of the film in a headless browser: text that is cut, text that leaves its box, text to read under 22 px.
 *
 *   node scripts/text.ts                     the whole film, every 2 seconds
 *   node scripts/text.ts --chapter claude    one chapter, or several: claude,decide
 *   node scripts/text.ts --every 0.5         another grid, in seconds
 *
 * In the scenes, `data-small` says that an element and all in it is scenery and need not be read, `data-crop` that whatever cuts text in it
 * does so on purpose. Inside a Screen only what a mark outlines must be 22 px. The looked-at frames are in out/text, a third of their size.
 */
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import timeline from "../src/timeline.json" with { type: "json" };
import type { Finding } from "./text-probe.tsx";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const value = (name: string) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const every = Number(value("every") ?? 2);
if (!(every > 0)) throw new Error("--every needs seconds");
const chosen = value("chapter")?.split(",") ?? timeline.chapters.map((c) => c.id);

const seen = new Map<number, Finding[]>();
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (part) => { body += part; });
  request.on("end", () => {
    if (body) { const { frame, found } = JSON.parse(body) as { frame: number; found: Finding[] }; seen.set(frame, found); }
    response.writeHead(200, { "access-control-allow-origin": "*" }).end();
  });
});
await new Promise<void>((ready) => { server.listen(0, "127.0.0.1", ready); });
const { port } = server.address() as AddressInfo;

// A film of one frame per grid step: the scenes sample the same clock as in every other profile.
const cli = (a: string[]) => new Promise<void>((done, fail) => {
  spawn(process.execPath, ["node_modules/@remotion/cli/remotion-cli.js", ...a, "--log=error"], { cwd: root, stdio: "inherit" })
    .on("exit", (status) => { if (status === 0) done(); else fail(new Error(`remotion ${a[0]} failed`)); });
});
const bundle = `node_modules/.cache/text-${process.pid}`;
rmSync(resolve(root, "out/text"), { recursive: true, force: true });
mkdirSync(resolve(root, "out/text"), { recursive: true });
let expected = 0;
try {
  await cli(["bundle", "scripts/text-probe.tsx", `--out-dir=${bundle}`]);
  for (const id of chosen) {
    const c = timeline.chapters.find((x) => x.id === id);
    if (!c) throw new Error(`no chapter ${id}; there are ${timeline.chapters.map((x) => x.id).join(", ")}`);
    const step = every * timeline.fps;
    const first = Math.ceil(c.from / step), last = Math.ceil(c.to / step) - 1;
    if (last < first) continue;
    expected += last - first + 1;
    await cli(["render", bundle, "text", `out/text/${id}`, "--sequence", "--image-format=jpeg", "--scale=0.3333333", `--frames=${first}-${last}`,
      `--props=${JSON.stringify({ fps: 1 / every, port })}`, `--concurrency=${value("concurrency") ?? 6}`]);
  }
} finally {
  server.close();
  rmSync(resolve(root, bundle), { recursive: true, force: true });
}

// The same text with the same problem is one finding, with the times at which it was seen.
const groups = new Map<string, { chapter: string; times: number[]; f: Finding }>();
for (const [frame, found] of [...seen].sort((a, b) => a[0] - b[0])) {
  const chapter = timeline.chapters.findLast((c) => c.from <= frame)!.id;
  for (const f of found) {
    const key = [chapter, f.kind, f.where, f.text].join("|");
    const g = groups.get(key) ?? { chapter, times: [], f };
    g.times.push(frame / timeline.fps);
    groups.set(key, g);
  }
}
let failed = seen.size !== expected;
for (const { chapter, times, f } of groups.values()) {
  // Seen once, it is most likely a window on its way in or out.
  const passing = f.kind === "over the edge of the picture" && times.length === 1;
  failed ||= !passing;
  process.stdout.write(`  ${passing ? "look" : "FAIL"}  ${chapter}  ${times[0]!.toFixed(1)} s${times.length > 1 ? ` and ${times.length - 1} more` : ""}  ${f.kind} (${f.detail})  "${f.text}"  ${f.where}\n`);
}
process.stdout.write(`${seen.size} of ${expected} frames looked at, ${groups.size} findings\n`);
process.exit(failed ? 1 : 0);
