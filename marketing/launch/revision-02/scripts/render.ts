/**
 * Renders the film from the Blender plates, natively at 60 fps.
 *
 *   node scripts/render.ts --preview              1080p, out/codemcp-once-1080p60.mp4
 *   node scripts/render.ts --master               4K, out/codemcp-once-4k60.mp4
 *   node scripts/render.ts --shot ask [--4k]      one shot, silent, out/shots/ask.mp4
 *   node scripts/render.ts --stills 100,900,2690  PNG frames in out/stills
 *   node scripts/render.ts --contact-sheet        docs/contact-sheet.jpg
 *
 * The 4K film uses 4K plates and the same vector interface at twice the pixel density: nothing is enlarged.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import timeline from "../timeline.json" with { type: "json" };
import { servePlates } from "./plates.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const value = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? undefined : args[i + 1];
};

const MODES = ["preview", "master", "shot", "stills", "contact-sheet"];
const KNOWN = [...MODES, "4k", "frames", "port", "concurrency"];
const unknown = args.filter((a) => a.startsWith("--") && !KNOWN.includes(a.slice(2)));
if (unknown.length || MODES.filter(flag).length !== 1) {
  process.stderr.write(`usage: render.ts --${MODES.join(" | --")} (see the head of this file)\n`);
  process.exit(2);
}

const PORT = Number(value("port") ?? 4680);
const uhd = flag("master") || flag("4k");
const props = `--props=${JSON.stringify({ plates: uhd ? 2160 : 1080, server: `http://127.0.0.1:${PORT}` })}`;
const cli = "node_modules/@remotion/cli/remotion-cli.js";
const run = (command: string[]) =>
  new Promise<void>((ok, no) => {
    // Asynchronous on purpose: this process also serves the plates.
    const p = spawn(process.execPath, command, { cwd: root, stdio: "inherit" });
    p.on("exit", (code) => (code === 0 ? ok() : no(new Error(`exit ${code}`))));
  });
const ffmpeg = (a: string[]) => {
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", ...a], { cwd: root, stdio: "inherit" });
  if (r.status !== 0) throw new Error("ffmpeg failed");
};

const server = await servePlates(PORT);
try {
  const stills = async (frames: number[], dir: string) => {
    mkdirSync(resolve(root, dir), { recursive: true });
    const bundle = "node_modules/.cache/film-bundle";
    await run([cli, "bundle", "src/index.ts", `--out-dir=${bundle}`]);
    for (const f of frames)
      await run([cli, "still", bundle, "picture", `${dir}/${String(f).padStart(4, "0")}.png`, `--frame=${f}`, `--scale=${uhd ? 2 : 1}`, props, "--log=error"]);
  };
  const list = value("stills");
  if (list) await stills(list.split(",").map(Number), "out/stills");
  else if (flag("contact-sheet")) {
    const c = timeline.cues;
    const frames = [
      c.ding1 + 4, 290, 440, 620, 820, 930, 1026, 1220, 1450, 1690, 1870, 2070,
      2240, 2400, c.allow - 8, 2690, 2860, 2908, 3040, 3300, 3400, 3500, 3640, 3850, 3960, 4060, 4180, 4500,
    ];
    await stills(frames, "out/sheet");
    ffmpeg([
      ...frames.flatMap((f) => ["-i", `out/sheet/${String(f).padStart(4, "0")}.png`]),
      "-filter_complex",
      `${frames.map((_, i) => `[${i}]scale=960:-1:flags=lanczos,setsar=1[v${i}];`).join("")}${frames.map((_, i) => `[v${i}]`).join("")}concat=n=${frames.length}:v=1:a=0,tile=4x7:padding=12:margin=12:color=0xEFE9DD`,
      "-frames:v", "1", "-q:v", "3", "docs/contact-sheet.jpg",
    ]);
  } else {
    const id = value("shot");
    const s = timeline.shots.find((x) => x.id === id);
    if (id && !s) throw new Error(`unknown shot ${id}`);
    const partial = value("frames") ? `out/part-${value("frames")}${uhd ? "-4k" : ""}.mp4` : undefined;
    const out = partial ?? (s ? `out/shots/${s.id}${uhd ? "-4k" : ""}.mp4` : `out/codemcp-once-${uhd ? "4k60" : "1080p60"}.mp4`);
    const range = value("frames") ?? (s ? `${s.from}-${s.to - 1}` : undefined);
    await run([
      cli, "render", "src/index.ts", s ? "picture" : "film", out, props,
      "--codec=h264", `--scale=${uhd ? 2 : 1}`, `--crf=${uhd ? 13 : 14}`, "--x264-preset=slow",
      "--pixel-format=yuv420p", "--color-space=bt709",
      "--image-format=png",
      ...(s ? ["--muted"] : ["--audio-codec=aac", "--audio-bitrate=320k"]),
      ...(range ? [`--frames=${range}`] : []),
      `--concurrency=${value("concurrency") ?? 8}`,
    ]);
    process.stdout.write(`rendered ${out}\n`);
  }
} finally {
  server.close();
}
