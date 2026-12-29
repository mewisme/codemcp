/**
 * Writes captions/: English SRT and VTT, a transcript and the chapter list, all from the clock of the film.
 * The film has no voice, so the captions carry its instructions and name the music.
 */
import timeline from "../src/timeline.json" with { type: "json" };
import { emit } from "./emit.ts";

/** Limits of players and of readers. */
const WIDE = 47, FAST = 20;
/** YouTube shows no chapters at all when one of them is shorter. */
const CHAPTER = 10;

interface Beat { id: string; chapter: string; from: number; to: number; title: string; note: string | null; captions: string[] | null }
const { fps, chapters } = timeline;
const beats = timeline.beats as Beat[];
const pad = (n: number, w = 2) => String(n).padStart(w, "0");
const stamp = (frame: number, dot: string) => {
  const ms = Math.round((frame / fps) * 1000);
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}${dot}${pad(ms % 1000, 3)}`;
};
const seconds = (frame: number) => Math.floor(frame / fps);
const short = (frame: number) => `${Math.floor(seconds(frame) / 60)}:${pad(seconds(frame) % 60)}`;

/** One line, or two lines as even as possible. Undefined when two lines are not enough. */
function wrap(text: string): string[] | undefined {
  if (text.length <= WIDE) return [text];
  const words = text.split(" ");
  const pairs = words.slice(1).map((_, i) => [words.slice(0, i + 1).join(" "), words.slice(i + 1).join(" ")]);
  const width = (p: string[]) => Math.max(...p.map((l) => l.length));
  const best = pairs.reduce((a, b) => (width(b) < width(a) ? b : a), pairs[0] ?? [text]);
  return width(best) <= WIDE ? best : undefined;
}

/** The text in blocks of at most two lines: whole sentences together while they fit, a long sentence in halves. */
function blocks(text: string): string[][] {
  const whole = wrap(text);
  if (whole) return [whole];
  const sentences = text.split(/(?<=[.?!]) /);
  if (sentences.length > 1) {
    const packed: string[] = [];
    for (const s of sentences) {
      const joined = `${packed.at(-1)} ${s}`;
      if (packed.length && wrap(joined)) packed[packed.length - 1] = joined;
      else packed.push(s);
    }
    return packed.flatMap(blocks);
  }
  const words = text.split(" "), half = Math.ceil(words.length / 2);
  if (words.length < 2) throw new Error(`caption word too long: ${text}`);
  return [words.slice(0, half), words.slice(half)].flatMap((w) => blocks(w.join(" ")));
}

interface Cue { from: number; to: number; text: string[] }
const cues: Cue[] = [];
const said = (b: Beat): string[] => b.captions ?? [b.title, ...(b.note ? [b.note] : [])];
for (const [i, b] of beats.entries()) {
  const texts: string[][] = [];
  for (const block of [...(i === 0 ? ["[Calm instrumental music]"] : []), ...said(b)].flatMap(blocks)) {
    const last = texts.at(-1);
    if (last?.length === 1 && block.length === 1) last.push(...block);
    else texts.push([...block]);
  }
  // Each cue gets time by its length; the constant is the time to find it.
  const size = (t: string[]) => t.join(" ").length + 12;
  const total = texts.reduce((n, t) => n + size(t), 0);
  let from = b.from + 6;
  for (const text of texts) {
    const to = from + ((b.to - b.from - 8) * size(text)) / total;
    cues.push({ from: Math.round(from), to: Math.round(to) - 2, text });
    from = to;
  }
}

const rate = (c: Cue) => c.text.join(" ").length / ((c.to - c.from) / fps);
const fast = cues.filter((c) => rate(c) > FAST);
if (fast.length) {
  process.stderr.write(`captions over ${FAST} characters per second; shorten the text or give the beat more seconds in script/screenplay.json:\n${fast
    .map((c) => `  ${beats.findLast((b) => b.from <= c.from)!.id}  ${rate(c).toFixed(1)}  ${c.text.join(" / ")}\n`).join("")}`);
  process.exit(1);
}

/** A chapter too short for YouTube is told together with the one after it. */
const listed: { from: number; title: string }[] = [];
let open: number | undefined;
for (const [i, c] of chapters.entries()) {
  const from = open ?? c.from;
  open = i < chapters.length - 1 && seconds(c.to) - seconds(from) < CHAPTER ? from : undefined;
  if (open === undefined) listed.push({ from, title: c.title });
}
if (seconds(timeline.frames) - seconds(listed.at(-1)!.from) < CHAPTER) throw new Error(`the last chapter is shorter than ${CHAPTER} s`);

const file = (text: string) => `${text.trimEnd()}\n`;
emit({
  "captions/codemcp-getting-started.en.srt": file(cues.map((c, i) => `${i + 1}\n${stamp(c.from, ",")} --> ${stamp(c.to, ",")}\n${c.text.join("\n")}\n`).join("\n")),
  "captions/codemcp-getting-started.en.vtt": file(`WEBVTT\n\n${cues.map((c) => `${stamp(c.from, ".")} --> ${stamp(c.to, ".")}\n${c.text.join("\n")}\n`).join("\n")}`),
  "captions/chapters.txt": file(listed.map((c) => `${short(c.from)} ${c.title}`).join("\n")),
  "captions/transcript.md": file(`# ${timeline.title}\n\nThe film has no voice. This is every instruction it shows, with the time it appears.\n\n${chapters
    .map((c) => `## ${short(c.from)} ${c.title}\n\n${beats.filter((b) => b.chapter === c.id).map((b) => `- **${short(b.from)}** ${said(b).map((s) => (/[.?!]$/.test(s) ? s : `${s}.`)).join(" ")}`).join("\n")}`)
    .join("\n\n")}`),
});
process.stdout.write(`${cues.length} cues, ${listed.length} chapters, fastest ${Math.max(...cues.map(rate)).toFixed(1)} characters per second\n`);
