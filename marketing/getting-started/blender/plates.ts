/**
 * Renders the meeting of the two halves into public/plates/intro (git-ignored). Without these frames the film draws the halves itself.
 *
 *   node blender/plates.ts                 every frame
 *   node blender/plates.ts --frames 20,57  only these
 *
 * BLENDER names the program when it is not on the PATH.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FLAT, GRID, halves } from "../src/chapters/intro/motion.ts";

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(here, "../public/plates/intro"), score = resolve(here, "../out/intro-motion.json");
const from = process.argv.indexOf("--frames");
const frames = from < 0 ? "" : (process.argv[from + 1] ?? "");
mkdirSync(out, { recursive: true });
mkdirSync(dirname(score), { recursive: true });
// Two frames beyond both ends give the motion blur something to look at.
writeFileSync(score, JSON.stringify({ grid: GRID, last: FLAT, poses: Array.from({ length: FLAT + 3 }, (_, t) => halves(t)) }));
const r = spawnSync(process.env.BLENDER ?? "blender", ["-b", "--factory-startup", "--python-exit-code", "1", "--python", resolve(here, "halves.py"), "--", score, out, frames], { stdio: "inherit" });
if (r.error) throw r.error;
process.exit(r.status ?? 1);
