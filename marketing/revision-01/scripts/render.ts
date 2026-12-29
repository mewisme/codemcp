/**
 * Renders the film. Every frame is drawn natively at 60 FPS; the 4K master is the same composition at
 * twice the pixel density (no upscaling, no interpolation).
 *
 *   node scripts/render.ts --preview            out/codemcp-launch-1080p60.mp4
 *   node scripts/render.ts --master             out/codemcp-launch-4k60.mp4
 *   node scripts/render.ts --scene gate [--4k]  out/scenes/gate.mp4
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const value = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? undefined : args[i + 1];
};

function run(command: string[]) {
  const r = spawnSync(process.execPath, command, { cwd: root, stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

const master = flag("master") || flag("4k");
const scene = value("scene");
const composition = scene ? `scene-${scene}` : "film";
const output = scene ? `out/scenes/${scene}${master ? "-4k" : ""}.mp4` : master ? "out/codemcp-launch-4k60.mp4" : "out/codemcp-launch-1080p60.mp4";

if (!scene && !flag("no-audio") && !existsSync(resolve(root, "public/audio/soundtrack.wav"))) run(["scripts/audio.ts"]);

run([
  "node_modules/@remotion/cli/remotion-cli.js",
  "render",
  "src/index.ts",
  composition,
  output,
  "--codec=h264",
  `--scale=${master ? 2 : 1}`,
  `--crf=${master ? 12 : 17}`,
  "--x264-preset=slow",
  "--pixel-format=yuv420p",
  "--color-space=bt709",
  `--image-format=${master ? "png" : "jpeg"}`,
  ...(master ? [] : ["--jpeg-quality=94"]),
  "--audio-codec=aac",
  "--audio-bitrate=320k",
  ...(value("concurrency") ? [`--concurrency=${value("concurrency")}`] : []),
  ...(value("frames") ? [`--frames=${value("frames")}`] : []),
]);
process.stdout.write(`rendered ${output}\n`);
