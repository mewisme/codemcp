/** Checks of the master that the shared QA does not make: format, every decoded frame, sound up to the end, captions and chapters. */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import timeline from "../src/timeline.json" with { type: "json" };

const file = process.argv[2] ?? "out/codemcp-getting-started-1080p60.mp4";
const sh = (command: string, args: string[]): string => {
  const r = spawnSync(command, args, { encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`${command} failed: ${r.stderr.slice(-2000)}`);
  return r.stdout + r.stderr;
};
const end = timeline.frames / timeline.fps;
/** The music may ring out in the last seconds, and only there. */
const TAIL = 1.5, FINALE = 15;

const probe = JSON.parse(sh("ffprobe", ["-v", "error", "-count_frames", "-show_streams", "-of", "json", file])) as { streams: Record<string, string | number>[] };
const v = probe.streams.find((s) => s.codec_type === "video"), a = probe.streams.find((s) => s.codec_type === "audio");
if (!v || !a) throw new Error(`${file} needs a picture and a sound`);

const quiet = [...sh("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", `atrim=0:${end - TAIL},silencedetect=noise=-50dB:d=1.5`, "-f", "null", "-"])
  .matchAll(/silence_start: (\S+)/g)].map((m) => `from ${Number(m[1]).toFixed(1)} s`);
const level = (from: number, to: number) => Number(/mean_volume: (\S+) dB/.exec(sh("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", `atrim=${from}:${to},volumedetect`, "-f", "null", "-"]))?.[1]);
// Effects are short, so without music the finale would be far quieter than the film.
const whole = level(0, end), finale = level(end - FINALE, end - TAIL);

const seconds = (s: string) => { const [h, m, r] = s.replace(",", ".").split(":").map(Number); return h! * 3600 + m! * 60 + r!; };
const cuesOf = (name: string) => [...readFileSync(`captions/codemcp-getting-started.en.${name}`, "utf8").matchAll(/(\S+) --> (\S+)\n([\s\S]*?)\n(?:\n|$)/g)]
  .map((m) => ({ from: seconds(m[1]!), to: seconds(m[2]!), text: m[3]!.split("\n") }));
const cues = cuesOf("srt"), rate = (c: (typeof cues)[number]) => c.text.join(" ").length / (c.to - c.from);
const listed = readFileSync("captions/chapters.txt", "utf8").trim().split("\n").map((l) => {
  const [, m, s, title] = /^(\d+):(\d\d) (.+)$/.exec(l) ?? [];
  return { at: Number(m) * 60 + Number(s), title };
});
const starts = new Map(timeline.chapters.map((c) => [c.title, Math.floor(c.from / timeline.fps)]));
const current = spawnSync(process.execPath, ["scripts/captions.ts", "--check"], { encoding: "utf8" });

const checks: [string, boolean, string][] = [
  ["H.264 1920x1080 yuv420p", v.codec_name === "h264" && v.width === 1920 && v.height === 1080 && v.pix_fmt === "yuv420p", `${v.codec_name} ${v.width}x${v.height} ${v.pix_fmt}`],
  ["Rec. 709, limited range", v.color_space === "bt709" && v.color_primaries === "bt709" && v.color_transfer === "bt709" && v.color_range === "tv", `${v.color_space} ${v.color_primaries} ${v.color_transfer} ${v.color_range}`],
  ["exact decoded frames", Number(v.nb_read_frames) === timeline.frames, `${v.nb_read_frames} of ${timeline.frames}`],
  ["AAC 48 kHz stereo", a.codec_name === "aac" && a.sample_rate === "48000" && a.channels === 2, `${a.codec_name} ${a.sample_rate} ${a.channels}`],
  ["audio as long as video", Math.abs(Number(a.duration) - Number(v.duration)) < 0.05, `${a.duration} s and ${v.duration} s`],
  [`no silence before the last ${TAIL} s`, quiet.length === 0, quiet.join(", ") || "none over 1.5 s"],
  [`music in the last ${FINALE} s`, finale > whole - 12, `${finale} dB, whole film ${whole} dB`],
  ["captions in order, inside the film", cues.length > 0 && cues.every((c, i) => c.from < c.to && c.to <= end && (i === 0 || c.from >= cues[i - 1]!.to)), `${cues.length} cues`],
  ["captions readable", cues.every((c) => c.text.length <= 2 && c.text.every((l) => l.length <= 47) && rate(c) <= 20.05), `fastest ${Math.max(...cues.map(rate)).toFixed(1)} characters per second`],
  ["SRT and VTT say the same", JSON.stringify(cues) === JSON.stringify(cuesOf("vtt")), ""],
  ["captions belong to this film", current.status === 0, current.stderr.trim()],
  ["chapters match, 10 s or longer", listed[0]?.at === 0 && listed.every((c, i) => (i === 0 || starts.get(c.title!) === c.at) && Math.floor(listed[i + 1]?.at ?? end) - c.at >= 10), `${listed.length} chapters`],
];
process.stdout.write(`\n${file}\n`);
for (const [name, ok, detail] of checks) process.stdout.write(`  ${ok ? "PASS" : "FAIL"}  ${name.padEnd(36)} ${detail}\n`);
process.exit(checks.every((c) => c[1]) ? 0 : 1);
