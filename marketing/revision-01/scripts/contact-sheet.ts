/**
 * Builds docs/contact-sheet.jpg from the rendered preview: one representative frame per beat of the story.
 *
 *   node scripts/contact-sheet.ts [video]
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";

const video = process.argv[2] ?? "out/codemcp-launch-1080p60.mp4";
/** Film frames, in story order. */
const FRAMES = [
  30, 200, 400,
  560, 760, 860,
  1060, 1350, 1560,
  1800, 2100, 2300,
  2430, 2750, 2980,
  3020, 3350, 3520,
  3640, 3750, 3860,
  4100, 4300, 4460,
];

const dir = "out/sheet";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

function ffmpeg(args: string[]) {
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", ...args], { stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

FRAMES.forEach((f, i) => {
  const stamp = (f / 60).toFixed(2);
  ffmpeg(["-ss", (f / 60).toFixed(4), "-i", video, "-frames:v", "1", "-vf", `scale=640:360,drawtext=fontfile='C\\:/Windows/Fonts/consola.ttf':text='${stamp}s  f${f}':x=12:y=h-30:fontsize=18:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=6`, `${dir}/${String(i).padStart(2, "0")}.png`]);
});
ffmpeg(["-framerate", "1", "-i", `${dir}/%02d.png`, "-vf", "tile=3x8:margin=12:padding=12:color=0x2a2a28", "-frames:v", "1", "-q:v", "3", "docs/contact-sheet.jpg"]);
process.stdout.write("wrote docs/contact-sheet.jpg\n");
