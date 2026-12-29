/**
 * Proves with one chapter that the render profiles are the same film: 960x540 at 30 fps, 1080p at 30 fps and 1080p at 60 fps last equally
 * long and show the same picture at the same moment. The moments are those with the most movement, where an error of one frame shows.
 *
 *   node scripts/profiles.ts intro
 */
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import timeline from "../src/timeline.json" with { type: "json" };

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const id = process.argv[2] ?? "intro";
const chapter = timeline.chapters.find((c) => c.id === id);
if (!chapter) throw new Error(`no chapter ${id}`);
const sh = (command: string, args: string[]): string => {
  const r = spawnSync(command, args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`${command} failed: ${r.stderr.slice(-2000)}`);
  return r.stdout + r.stderr;
};

const film = `out/chapters/${id}-60.mp4`;
for (const options of [["--60"], [], ["--half"]]) sh(process.execPath, ["scripts/render.ts", "--chapter", id, ...options]);

/** Likeness of picture `a` of the 60 fps film and picture `b` of another file, both at 960x540. */
const ssim = (a: number, file: string, b: number): number => {
  const pick = (i: number, n: number, name: string) => `[${i}]select=eq(n\\,${n}),scale=960:540:flags=area,setpts=0[${name}]`;
  return Number(/All:([\d.]+)/.exec(sh("ffmpeg", ["-hide_banner", "-i", film, "-i", file, "-filter_complex", `${pick(0, a, "a")};${pick(1, b, "b")};[a][b]ssim`, "-frames:v", "1", "-f", "null", "-"]))?.[1]);
};

const moves = [...sh("ffmpeg", ["-hide_banner", "-nostats", "-i", film, "-vf", "scale=480:-1,signalstats,metadata=print:key=lavfi.signalstats.YDIF:file=-", "-f", "null", "-"]).matchAll(/YDIF=(\S+)/g)].map((m) => Number(m[1]));
const moments: number[] = [];
for (const [n, d] of [...moves.entries()].sort((a, b) => b[1] - a[1])) {
  if (moments.length === 6) break;
  if (n % 2 || n < 4 || n > moves.length - 5 || moments.some((m) => Math.abs(m - n) <= 30)) continue;
  // The next moves are smaller still: a frame that looks like its neighbours cannot show an error of timing.
  if (Math.max(ssim(n, film, n - 2), ssim(n, film, n + 2)) > 0.99) { if (d < 0.05) break; continue; }
  moments.push(n);
}
if (moments.length < 3) throw new Error(`too little moves in ${id} to prove anything; choose another chapter`);
moments.sort((a, b) => a - b);

let failed = false;
const report = (ok: boolean, text: string) => { failed ||= !ok; process.stdout.write(`  ${ok ? "PASS" : "FAIL"}  ${text}\n`); };
const wanted = (chapter.to - chapter.from) / timeline.fps;
for (const [file, fps] of [[film, 60], [`out/chapters/${id}.mp4`, 30], [`out/chapters/${id}-half.mp4`, 30]] as const) {
  const [width, height, rate, length, frames] = sh("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "stream=width,height,avg_frame_rate,duration,nb_frames", "-of", "csv=p=0", file]).trim().split(",");
  report(rate === `${fps}/1` && Number(frames) === wanted * fps && Math.abs(Number(length) - wanted) < 0.001, `${file}  ${width}x${height}, ${rate} fps, ${frames} frames, ${length} s`);
  if (fps === 60) continue;
  for (const n of moments) {
    const [same, before, after] = [ssim(n, file, n / 2), ssim(n, file, n / 2 - 1), ssim(n, file, n / 2 + 1)];
    report(same > 0.95 && same > before && same > after, `  at ${(n / 60).toFixed(2)} s  same moment ${same.toFixed(4)}, one frame earlier ${before.toFixed(4)}, later ${after.toFixed(4)}`);
  }
}
process.exit(failed ? 1 : 0);
