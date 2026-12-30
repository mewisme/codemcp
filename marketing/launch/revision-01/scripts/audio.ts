/**
 * Renders the film's soundtrack to public/audio/soundtrack.wav: the score of src/audio/score.ts plus
 * every scene's sound cues. Deterministic; run with `node scripts/audio.ts`.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { automate, bus, mixInto, SR, stereo, type Stereo } from "../src/audio/dsp.ts";
import { bandLimit, limit, loudness, peakDb, writeWav } from "../src/audio/master.ts";
import { reverb } from "../src/audio/reverb.ts";
import { composeScore, silences } from "../src/audio/score.ts";
import { renderCue } from "../src/audio/sfx.ts";
import { cues as anywhere } from "../src/scenes/anywhere/cues.ts";
import { cues as ask } from "../src/scenes/ask/cues.ts";
import { cues as gate } from "../src/scenes/gate/cues.ts";
import { cues as green } from "../src/scenes/green/cues.ts";
import { cues as investigate } from "../src/scenes/investigate/cues.ts";
import { cues as lockup } from "../src/scenes/lockup/cues.ts";
import { cues as middleware } from "../src/scenes/middleware/cues.ts";
import { cues as thread } from "../src/scenes/thread/cues.ts";
import { cues as twoTools } from "../src/scenes/two-tools/cues.ts";
import type { Cue } from "../src/timeline/cue.ts";
import { BAR, sceneSpec, TOTAL, type SceneId } from "../src/timeline/timeline.ts";

const TARGET_LUFS = -15;
const CEILING_DBTP = -1.3;
const OUTPUT = fileURLToPath(new URL("../public/audio/soundtrack.wav", import.meta.url));

const CUES: Record<SceneId, readonly Cue[]> = {
  middleware,
  thread,
  ask,
  investigate,
  "two-tools": twoTools,
  gate,
  green,
  anywhere,
  lockup,
};

const started = performance.now();

const { band, quiet } = composeScore();
const effects = bus();
/** Effects before the "middleware" freeze share the band's hard cut, tails included. */
const storm = bus();
const freeze = 2 * BAR;
let count = 0;
for (const [id, cues] of Object.entries(CUES) as [SceneId, readonly Cue[]][]) {
  const from = sceneSpec(id).from;
  for (const cue of cues) {
    const frame = Math.max(0, from + cue.f);
    renderCue(frame < freeze - 2 ? storm : effects, cue, frame, count++);
  }
}

/** A bus with its own reverb return folded in. */
function wet(source: { dry: Stereo; send: Stereo }, t60: number, level: number): Stereo {
  const out = source.dry;
  mixInto(out, reverb(source.send, t60), level);
  return out;
}

const mix = stereo();
const music = wet(band, 2.8, 0.55);
silences(music);
mixInto(mix, music);
mixInto(mix, wet(quiet, 3.6, 0.6));
const cut = wet(storm, 0.8, 0.4);
automate(cut, [
  [0, 1],
  [freeze - 3, 1],
  [freeze + 3, 0],
]);
mixInto(mix, cut, 0.85);
mixInto(mix, wet(effects, 2.2, 0.5), 0.85);

bandLimit(mix, 28, 15500);
// The reverb tail closes exactly on the last sample.
automate(mix, [
  [0, 1],
  [TOTAL - 150, 1],
  [TOTAL - 75, 0.4],
  [TOTAL - 24, 0.07],
  [TOTAL - 2, 0],
]);

// Gain to the loudness target, limit, then correct for what the limiter took.
let gain = 10 ** ((TARGET_LUFS - loudness(mix)) / 20);
const master = stereo();
let reduction = 0;
for (let pass = 0; pass < 2; pass++) {
  master.l.set(mix.l);
  master.r.set(mix.r);
  for (let i = 0; i < master.l.length; i++) {
    master.l[i]! *= gain;
    master.r[i]! *= gain;
  }
  reduction = limit(master, CEILING_DBTP);
  if (pass === 0) gain *= 10 ** ((TARGET_LUFS - loudness(master)) / 20);
}

mkdirSync(dirname(OUTPUT), { recursive: true });
writeWav(OUTPUT, master);

process.stdout.write(
  `${OUTPUT}\n${master.l.length} samples per channel (${(master.l.length / SR).toFixed(3)} s), ${count} cues\n` +
    `${loudness(master).toFixed(2)} LUFS integrated, ${peakDb(master).toFixed(2)} dBTP, limiter ${reduction.toFixed(1)} dB max\n` +
    `${((performance.now() - started) / 1000).toFixed(1)} s\n`,
);
