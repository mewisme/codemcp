/**
 * Renders the film. Every profile samples the same clock, so length, beats and sound agree.
 *
 *   node scripts/render.ts --draft                   960x540 at 30 fps, out/draft.mp4
 *   node scripts/render.ts --preview                 1920x1080 at 30 fps, out/preview.mp4
 *   node scripts/render.ts --master                  1920x1080 at 60 fps, out/codemcp-getting-started-1080p60.mp4
 *   node scripts/render.ts --sound                   puts a new mix under the picture of the last master, in seconds
 *   node scripts/render.ts --voice                   the narrated version: the master's picture with mix-voice.wav (python audio/voice.py)
 *   node scripts/render.ts --chapter claude          one chapter, silent, 30 fps, out/chapters/claude.mp4
 *                                                    (--60: 60 fps, claude-60.mp4; --half: 960x540 as in the draft, claude-half.mp4)
 *   node scripts/render.ts --stills cl.code+3,900    frames as out/stills/<name>.png; `beat+seconds` or a film frame of 1/60 s
 *   node scripts/render.ts --contact-sheet           docs/contact-sheet.jpg
 *
 * --dir <folder> changes the folder of stills, --concurrency <n> the number of browser tabs.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import timeline from "../src/timeline.json" with { type: "json" };

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const value = (name: string) => (flag(name) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const MODES = ["draft", "preview", "master", "sound", "voice", "chapter", "stills", "contact-sheet"];
if (MODES.filter(flag).length !== 1) {
  process.stderr.write(`usage: render.ts --${MODES.join(" | --")} (see the head of this file)\n`);
  process.exit(2);
}

const PICTURE = "out/picture.mp4", MASTER = "out/codemcp-getting-started-1080p60.mp4", MIX = "public/audio/mix.wav", MIX_OF = "public/audio/mix.json";
const cli = "node_modules/@remotion/cli/remotion-cli.js";
const run = (command: string, a: string[]) => {
  const r = spawnSync(command, a, { cwd: root, stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${command} ${a[1] ?? ""} failed`);
};

/** `cl.code+3` is three seconds into that beat; a bare number is a film frame. */
function frameOf(place: string): number {
  if (/^\d+$/.test(place)) return Number(place);
  const [id, seconds] = place.split("+");
  const b = timeline.beats.find((x) => x.id === id);
  if (!b) throw new Error(`no beat ${id}`);
  return Math.min(b.to - 1, Math.round(b.from + Number(seconds ?? 0) * timeline.fps));
}

function stills(places: string[], dir: string): string[] {
  mkdirSync(resolve(root, dir), { recursive: true });
  const bundle = `node_modules/.cache/film-${process.pid}`;
  run(process.execPath, [cli, "bundle", "src/index.ts", `--out-dir=${bundle}`, "--log=error"]);
  try {
    return places.map((place) => {
      const out = `${dir}/${place.replace("+", "_")}.png`;
      run(process.execPath, [cli, "still", bundle, "film", out, `--frame=${frameOf(place)}`, `--props=${JSON.stringify({ silent: true })}`, "--log=error"]);
      return out;
    });
  } finally {
    rmSync(resolve(root, bundle), { recursive: true, force: true });
  }
}

/** A mix made for another cut must not reach a film: it would end too early or too late, or its effects would miss their clicks. */
function checkMix(): void {
  for (const script of ["timeline", "sounds"]) {
    if (spawnSync(process.execPath, [`scripts/${script}.ts`, "--check"], { cwd: root }).status !== 0) throw new Error(`the ${script} file is old: run pnpm ${script}, then python audio/mix.py`);
  }
  const sha = (name: string) => createHash("sha256").update(readFileSync(resolve(root, name))).digest("hex");
  const now = { frames: timeline.frames, timeline: sha("src/timeline.json"), sounds: sha("audio/build/sounds.json") };
  const made = (existsSync(resolve(root, MIX_OF)) ? JSON.parse(readFileSync(resolve(root, MIX_OF), "utf8")) : {}) as Partial<typeof now>;
  const old = (["frames", "timeline", "sounds"] as const).filter((k) => made[k] !== now[k]);
  if (old.length) throw new Error(`${MIX} was made from other ${old.join(", ")}: run python audio/mix.py`);
  const r = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=duration_ts,sample_rate", "-of", "csv=p=0", MIX], { cwd: root, encoding: "utf8" });
  const [rate, samples] = r.stdout.trim().split(",").map(Number);
  const wanted = (timeline.frames / timeline.fps) * 48_000;
  if (r.status !== 0 || rate !== 48_000 || samples !== wanted) throw new Error(`${MIX} has ${samples} samples, the film needs ${wanted}: run python audio/mix.py`);
}

/** The picture is copied, not encoded again. */
function sound(): void {
  checkMix();
  const r = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "stream=nb_frames", "-of", "csv=p=0", PICTURE], { cwd: root, encoding: "utf8" });
  if (Number(r.stdout) !== timeline.frames) throw new Error(`${PICTURE} has ${r.stdout.trim() || "no"} frames, the film has ${timeline.frames}: run pnpm render:master`);
  run("ffmpeg", ["-v", "error", "-y", "-i", PICTURE, "-i", MIX, "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "320k",
    "-map_metadata", "-1", "-metadata", `title=${timeline.title}`, "-movflags", "+faststart", MASTER]);
}

/** The same picture with the narrated mix, which must be as long as the film. */
function voice(): void {
  const r = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=duration_ts", "-of", "csv=p=0", "public/audio/mix-voice.wav"], { cwd: root, encoding: "utf8" });
  if (Number(r.stdout.trim()) !== (timeline.frames / timeline.fps) * 48_000) throw new Error("public/audio/mix-voice.wav is missing or belongs to another cut: run python audio/voice.py");
  run("ffmpeg", ["-v", "error", "-y", "-i", PICTURE, "-i", "public/audio/mix-voice.wav", "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "320k",
    "-map_metadata", "-1", "-metadata", `title=${timeline.title} (narrated)`, "-movflags", "+faststart", MASTER.replace(".mp4", "-voice.mp4")]);
}

function movie(out: string, options: { composition: string; fps: number; scale?: number; silent?: boolean; fine?: boolean }): void {
  run(process.execPath, [cli, "render", "src/index.ts", options.composition, out,
    `--props=${JSON.stringify({ ...(options.composition === "film" ? {} : { chapter: options.composition.slice(8) }), fps: options.fps, silent: options.silent ?? false })}`,
    "--codec=h264", "--pixel-format=yuv420p", "--color-space=bt709", `--scale=${options.scale ?? 1}`,
    ...(options.fine ? ["--crf=14", "--x264-preset=slow", "--image-format=png"] : ["--crf=20", "--x264-preset=veryfast", "--image-format=jpeg"]),
    ...(options.silent ? ["--muted"] : ["--audio-codec=aac", "--audio-bitrate=320k"]),
    `--concurrency=${value("concurrency") ?? 8}`]);
  process.stdout.write(`rendered ${out}\n`);
}

if (flag("stills")) stills((value("stills") ?? "").split(","), value("dir") ?? "out/stills");
else if (flag("contact-sheet")) {
  // Every beat once, a little after its middle, where its action is visible.
  const files = stills(timeline.beats.map((b) => String(Math.round(b.from + (b.to - b.from) * 0.62))), "out/sheet");
  const columns = 6, rows = Math.ceil(files.length / columns);
  run("ffmpeg", ["-v", "error", "-y", ...files.flatMap((f) => ["-i", f]), "-filter_complex",
    `${files.map((_, i) => `[${i}]scale=480:-1:flags=lanczos,setsar=1[v${i}];`).join("")}${files.map((_, i) => `[v${i}]`).join("")}concat=n=${files.length}:v=1:a=0,tile=${columns}x${rows}:padding=8:margin=8:color=0xE4DDD2`,
    "-frames:v", "1", "-q:v", "4", "docs/contact-sheet.jpg"]);
} else if (flag("sound")) sound();
else if (flag("voice")) voice();
else if (flag("chapter")) movie(`out/chapters/${value("chapter")}${flag("60") ? "-60" : ""}${flag("half") ? "-half" : ""}.mp4`, { composition: `chapter-${value("chapter")}`, fps: flag("60") ? 60 : 30, scale: flag("half") ? 0.5 : 1, silent: true });
else if (flag("master")) {
  checkMix();
  movie(PICTURE, { composition: "film", fps: 60, silent: true, fine: true });
  sound();
} else {
  checkMix();
  if (flag("draft")) movie("out/draft.mp4", { composition: "film", fps: 30, scale: 0.5 });
  else movie("out/preview.mp4", { composition: "film", fps: 30 });
}
