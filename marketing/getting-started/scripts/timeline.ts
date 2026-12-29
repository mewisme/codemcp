/** Writes src/timeline.json, the one clock of picture, music, effects and captions, from script/screenplay.json. */
import { readFileSync } from "node:fs";
import { emit } from "./emit.ts";

interface Beat { id: string; seconds: number; title: string; note?: string; captions?: string[] }
const play = JSON.parse(readFileSync("script/screenplay.json", "utf8")) as { title: string; fps: number; chapters: { id: string; title: string; beats: Beat[] }[] };
let clock = 0;
const beats: object[] = [];
const chapters = play.chapters.map((c) => {
  const from = clock;
  for (const b of c.beats) {
    // Even lengths keep every boundary on a frame of the 30 fps profiles too.
    const to = clock + Math.round((b.seconds * play.fps) / 2) * 2;
    beats.push({ id: b.id, chapter: c.id, from: clock, to, title: b.title, note: b.note ?? null, captions: b.captions ?? null });
    clock = to;
  }
  return { id: c.id, title: c.title, from, to: clock };
});
// The shared QA reads `shots`: the frames where a jump of the picture is planned.
const shots = (beats as { from: number }[]).map((b) => ({ from: b.from }));
emit({ "src/timeline.json": `${JSON.stringify({ title: play.title, fps: play.fps, frames: clock, chapters, shots, beats }, null, 1)}\n` });
for (const c of chapters) {
  const s = Math.floor(c.from / play.fps);
  process.stdout.write(`${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}  ${((c.to - c.from) / play.fps).toFixed(1).padStart(5)} s  ${c.title}\n`);
}
process.stdout.write(`${clock} frames, ${(clock / play.fps).toFixed(1)} s\n`);
