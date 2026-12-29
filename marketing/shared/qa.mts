/**
 * Technical QA of a rendered file: stream format, constant 60 FPS, frame count, duration, audio format,
 * loudness, true peak, unintended black or frozen stretches, one-frame jumps away from the planned cuts.
 *
 *   node ../shared/qa.mts --timeline timeline.json out/film.mp4 [...]
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

interface Stream { codec_type: string; codec_name: string; width?: number; height?: number; r_frame_rate: string; avg_frame_rate: string; nb_frames?: string; sample_rate?: string; channels?: number; pix_fmt?: string; color_space?: string; duration?: string }

function sh(command: string, args: string[]): string {
  const r = spawnSync(command, args, { encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`${command} failed: ${r.stderr.slice(-2000)}`);
  return r.stdout + r.stderr;
}

const args = process.argv.slice(2);
interface Timeline { frames: number; shots: { from: number }[] }
const timeline = args[0] === "--timeline" ? (JSON.parse(readFileSync(args.splice(0, 2)[1] ?? "", "utf8")) as Timeline) : undefined;
if (!timeline || !args.length) throw new Error("usage: qa.mts --timeline <timeline.json> <file> [...]");
const expected = timeline.frames;
const cuts = new Set(timeline.shots.map((s) => s.from));

/** Frames that differ from the one before far more than their neighbours do, away from a planned cut: glitches, pops. */
function jumps(file: string): string[] {
  const log = sh("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-vf", "scale=480:-1,signalstats,metadata=print:key=lavfi.signalstats.YDIF:file=-", "-f", "null", "-"]);
  const d = [...log.matchAll(/YDIF=(\S+)/g)].map((m) => Number(m[1]));
  return d.flatMap((v, i) => {
    if (i === 0 || cuts.has(i)) return [];
    const near = [i - 3, i - 2, i + 2, i + 3].filter((k) => k > 0 && k < d.length && !cuts.has(k)).map((k) => d[k] ?? 0);
    return v > 3 && v > 4 * Math.max(0.1, ...near) ? [`${i} (${v.toFixed(1)})`] : [];
  });
}
let failed = false;

for (const file of args) {
  const probe = JSON.parse(spawnSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", file], { encoding: "utf8" }).stdout) as { streams: Stream[] };
  const v = probe.streams.find((s) => s.codec_type === "video")!;
  const a = probe.streams.find((s) => s.codec_type === "audio")!;
  // Every packet 1/60 s apart proves a constant frame rate.
  const pts = sh("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "packet=pts_time", "-of", "csv=p=0", file])
    .split("\n").filter((l) => l.trim()).map(Number).filter((n) => Number.isFinite(n)).sort((x, y) => x - y);
  const gaps = pts.slice(1).map((t, i) => t - pts[i]!);
  const filtered = sh("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-vf", "blackdetect=d=0.25:pix_th=0.06,freezedetect=n=0.0005:d=1.5", "-af", "ebur128=peak=true", "-f", "null", "-"]);
  const loudness = /Integrated loudness:\s+I:\s+(-?[\d.]+) LUFS/.exec(filtered)?.[1];
  const peak = /True peak:\s+Peak:\s+(-?[\d.]+) dBFS/.exec(filtered)?.[1];
  const stray = jumps(file);
  const checks: [string, boolean, string][] = [
    ["video", v.codec_name === "h264" && v.pix_fmt !== undefined, `${v.codec_name} ${v.width}x${v.height} ${v.pix_fmt} ${v.color_space ?? ""}`],
    ["frame rate", v.r_frame_rate === "60/1" && v.avg_frame_rate === "60/1", `r=${v.r_frame_rate} avg=${v.avg_frame_rate}`],
    ["constant spacing", gaps.every((g) => Math.abs(g - 1 / 60) < 0.0005), `min ${Math.min(...gaps).toFixed(5)} max ${Math.max(...gaps).toFixed(5)}`],
    ["frames", Number(v.nb_frames) === expected, `${v.nb_frames}`],
    ["duration", Math.abs(Number(v.duration) - expected / 60) < 0.05, `${v.duration} s`],
    ["audio", a.sample_rate === "48000" && a.channels === 2, `${a.codec_name} ${a.sample_rate} Hz ${a.channels} ch`],
    ["loudness", loudness !== undefined && Number(loudness) > -18 && Number(loudness) < -13, `${loudness} LUFS`],
    ["true peak", peak !== undefined && Number(peak) <= -0.5, `${peak} dBTP`],
    ["no stray jumps", stray.length === 0, stray.join(", ") || "none"],
  ];
  process.stdout.write(`\n${file}\n`);
  for (const [name, ok, detail] of checks) {
    failed ||= !ok;
    process.stdout.write(`  ${ok ? "PASS" : "FAIL"}  ${name.padEnd(17)} ${detail}\n`);
  }
  for (const line of filtered.split("\n").filter((l) => /black_start|freeze_start|freeze_duration/.test(l))) process.stdout.write(`  note  ${line.trim()}\n`);
}
process.exit(failed ? 1 : 0);
