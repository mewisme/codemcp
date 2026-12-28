/**
 * Technical QA of a rendered file: stream format, constant 60 FPS, frame count, duration, audio format,
 * loudness, true peak, unintended black or frozen stretches.
 *
 *   node scripts/qa.ts out/codemcp-launch-1080p60.mp4 [...]
 */
import { spawnSync } from "node:child_process";

interface Stream { codec_type: string; codec_name: string; width?: number; height?: number; r_frame_rate: string; avg_frame_rate: string; nb_frames?: string; sample_rate?: string; channels?: number; pix_fmt?: string; color_space?: string; duration?: string }

function sh(command: string, args: string[]): string {
  const r = spawnSync(command, args, { encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`${command} failed: ${r.stderr.slice(-2000)}`);
  return r.stdout + r.stderr;
}

const files = process.argv.slice(2);
let failed = false;

for (const file of files.length ? files : ["out/codemcp-launch-1080p60.mp4", "out/codemcp-launch-4k60.mp4"]) {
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
  const checks: [string, boolean, string][] = [
    ["video", v.codec_name === "h264" && v.pix_fmt !== undefined, `${v.codec_name} ${v.width}x${v.height} ${v.pix_fmt} ${v.color_space ?? ""}`],
    ["frame rate", v.r_frame_rate === "60/1" && v.avg_frame_rate === "60/1", `r=${v.r_frame_rate} avg=${v.avg_frame_rate}`],
    ["constant spacing", gaps.every((g) => Math.abs(g - 1 / 60) < 0.0005), `min ${Math.min(...gaps).toFixed(5)} max ${Math.max(...gaps).toFixed(5)}`],
    ["frames", v.nb_frames === "4500", `${v.nb_frames}`],
    ["duration", Math.abs(Number(v.duration) - 75) < 0.05, `${v.duration} s`],
    ["audio", a.sample_rate === "48000" && a.channels === 2, `${a.codec_name} ${a.sample_rate} Hz ${a.channels} ch`],
    ["loudness", loudness !== undefined && Number(loudness) > -18 && Number(loudness) < -13, `${loudness} LUFS`],
    ["true peak", peak !== undefined && Number(peak) <= -0.5, `${peak} dBTP`],
  ];
  process.stdout.write(`\n${file}\n`);
  for (const [name, ok, detail] of checks) {
    failed ||= !ok;
    process.stdout.write(`  ${ok ? "PASS" : "FAIL"}  ${name.padEnd(17)} ${detail}\n`);
  }
  for (const line of filtered.split("\n").filter((l) => /black_start|freeze_start|freeze_duration/.test(l))) process.stdout.write(`  note  ${line.trim()}\n`);
}
process.exit(failed ? 1 : 0);
