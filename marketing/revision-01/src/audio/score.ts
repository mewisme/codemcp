/**
 * "Keep the keys": the 30-bar score, D major, 96 BPM. Every position is a video frame from the
 * timeline (BAR = 150, BEAT = 37.5), so the music and the picture share one grid.
 */
import { BAR, BEAT, sceneSpec } from "../timeline/timeline.ts";
import { atFrame, automate, biquad, bus, hz, noise, SR, TAU, voice, type Bus } from "./dsp.ts";
import { bass, breath, epiano, kick, pad, pluck, rim, shaker } from "./instruments.ts";

const FPS_PER_SECOND = 60;
const sec = (frames: number): number => frames / FPS_PER_SECOND;
const bar = (n: number): number => (n - 1) * BAR;

interface Chord {
  root: number;
  pad: readonly number[];
  keys: readonly number[];
}

const Dmaj9: Chord = { root: 38, pad: [50, 57, 61, 64], keys: [62, 66, 69, 73, 76] };
const Bm9: Chord = { root: 35, pad: [47, 54, 57, 61], keys: [59, 62, 66, 69, 73] };
const Gmaj9: Chord = { root: 31, pad: [43, 54, 57, 59], keys: [59, 62, 66, 69, 71] };
const Asus: Chord = { root: 33, pad: [45, 52, 55, 62], keys: [57, 62, 64, 67, 71] };
const Em9: Chord = { root: 40, pad: [52, 55, 59, 62, 66], keys: [59, 62, 64, 67, 71] };

/** The tap that lets the edit through (gate, local frame 590). */
export const TAP = sceneSpec("gate").from + 590;
const CUT = 2 * BAR; // "You are the middleware"
const GATE_STOP = sceneSpec("gate").from + 40;

/** Bars 1–3: dry, nervous, doubling its own pace until it stops. */
function tension(out: Bus): void {
  // Knocks: quarters, eighths, sixteenths, then triplets of sixteenths into the cut.
  const hits: number[] = [];
  for (let f = 0; f < CUT; f += f < BEAT * 2 ? BEAT : f < BAR ? BEAT / 2 : f < BAR * 1.5 ? BEAT / 4 : BEAT / 6) hits.push(f);
  hits.forEach((f, i) => {
    const push = 0.45 + 0.55 * (f / CUT);
    rim(out, atFrame(f), 0.13 * push * (i % 2 === 0 ? 1 : 0.6), i % 2 === 0 ? -0.3 : 0.35, 100 + i, 0.05);
  });
  for (let b = 0; b < CUT / BEAT; b++) {
    const f = b * BEAT;
    kick(out, atFrame(f), 0.3 + 0.03 * b);
    bass(out, atFrame(f + BEAT / 2), b % 4 === 3 ? 27 + 12 : 26 + 12, sec(BEAT / 4), 0.11 + 0.012 * b);
  }
  // A minor second that swells underneath.
  pad(out, 0, sec(CUT), [50, 51], { gain: 0.03, attack: sec(CUT), release: 0.02, cutoff: 800, send: 0.1 });
  for (let i = 0; i < 16; i++) {
    pluck(out, atFrame(BAR + (i * BEAT) / 2), [62, 65, 69, 70][i % 4]! + (i >= 8 ? 12 : 0), 0.02 + i * 0.003, i % 2 ? 0.5 : -0.5, 1500);
  }
}

/** Bars 4–6: the pad opens and the electric piano states the motif (A–E–F#). */
function opening(out: Bus): void {
  const chords = [Dmaj9, Bm9, Gmaj9];
  chords.forEach((c, i) => {
    pad(out, atFrame(bar(4 + i)), sec(BAR), c.pad, { gain: 0.04, attack: i === 0 ? 1.4 : 0.5, cutoff: 900 + i * 180 });
    bass(out, atFrame(bar(4 + i)), c.root, sec(BAR * 0.92), i === 0 ? 0.1 : 0.14);
  });
  pad(out, atFrame(bar(6) + 2 * BEAT), sec(2 * BEAT), [57, 62], { gain: 0.02, attack: 1, cutoff: 1400 });
  const melody: readonly (readonly [number, number, number])[] = [
    [bar(4) + BEAT, 69, 1.4],
    [bar(4) + BEAT * 2, 76, 1.4],
    [bar(4) + BEAT * 3, 78, 2.2],
    [bar(5) + BEAT, 74, 1],
    [bar(5) + BEAT * 1.5, 73, 1],
    [bar(5) + BEAT * 2.5, 69, 1.8],
    [bar(6), 71, 1],
    [bar(6) + BEAT, 74, 1],
    [bar(6) + BEAT * 2, 76, 1],
    [bar(6) + BEAT * 3, 73, 1.4],
  ];
  for (const [f, midi, len] of melody) epiano(out, atFrame(f), midi, len, 0.13, (midi - 73) / 18, 0.55);
  for (let i = 0; i < 3; i++) {
    for (const [k, midi] of chords[i]!.keys.slice(0, 3).entries()) {
      epiano(out, atFrame(bar(4 + i)) + k * 900, midi, sec(BAR * 0.8), 0.04, -0.2 + k * 0.2, 0.5);
    }
  }
}

interface GrooveBar {
  chord: Chord;
  /** 0 = first pulse, 3 = everything playing. */
  level: number;
}

function grooveBar(out: Bus, n: number, { chord, level }: GrooveBar): void {
  const at = bar(n);
  const beat = (b: number) => atFrame(at + b * BEAT);
  pad(out, beat(0), sec(BAR * 0.96), chord.pad, { gain: 0.027 + level * 0.002, attack: 0.25, release: 0.7, cutoff: 900 + level * 260 });

  for (const b of level >= 2 ? [0, 1, 2, 3] : [0, 2]) kick(out, beat(b), level >= 2 ? 0.36 : 0.3);
  if (level >= 3) kick(out, beat(3.75), 0.14);
  if (level >= 1) {
    rim(out, beat(1), 0.07, 0.15, n * 11 + 1, 0.35);
    rim(out, beat(3), 0.08, 0.15, n * 11 + 2, 0.35);
  }
  const steps = level >= 2 ? 16 : 8;
  for (let i = 0; i < steps; i++) {
    const offbeat = steps === 16 ? i % 4 === 2 : i % 2 === 1;
    // A light swing on the off sixteenths.
    const swing = steps === 16 && i % 2 === 1 ? 2.2 : 0;
    shaker(out, atFrame(at + (i * BAR) / steps + swing), offbeat ? 0.075 : 0.035, i % 2 ? 0.45 : 0.25, n * 100 + i);
  }

  const line: readonly (readonly [number, number, number])[] =
    level >= 2
      ? [[0, 0, 0.7], [0.75, 0, 0.4], [1.5, 12, 0.4], [2, 0, 0.9], [3.5, 7, 0.4]]
      : [[0, 0, 1.4], [2.5, 0, 1]];
  for (const [b, up, len] of line) {
    const midi = chord.root + up;
    bass(out, beat(b), midi < 33 ? midi + 12 : midi, sec(len * BEAT), 0.17);
  }

  for (const b of level >= 1 ? [0.5, 2.25] : [0.5]) {
    chord.keys.slice(1, 4).forEach((midi, k) => epiano(out, beat(b) + k * 500, midi, sec(BEAT * 1.1), 0.042, -0.25 + k * 0.25, 0.4));
  }
  if (level >= 2) {
    const order = [0, 2, 4, 1, 3, 2, 4, 3];
    order.forEach((k, i) => pluck(out, beat(i / 2), chord.keys[k]! + 12, i % 2 ? 0.026 : 0.038, i % 2 ? 0.55 : -0.55, 1400 + level * 300));
  }
}

/** Bars 7–13: the pulse arrives and builds while CodeMCP investigates. */
function groove(out: Bus): void {
  const bars: readonly GrooveBar[] = [
    { chord: Dmaj9, level: 0 },
    { chord: Bm9, level: 0 },
    { chord: Gmaj9, level: 1 },
    { chord: Asus, level: 1 },
    { chord: Em9, level: 2 },
    { chord: Bm9, level: 2 },
    { chord: Gmaj9, level: 3 },
  ];
  bars.forEach((b, i) => grooveBar(out, 7 + i, b));
  const hook: readonly (readonly [number, number])[] = [
    [bar(9) + BEAT * 3, 78],
    [bar(9) + BEAT * 3.5, 76],
    [bar(10) + BEAT * 3, 74],
    [bar(11) + BEAT * 3, 79],
    [bar(11) + BEAT * 3.5, 78],
    [bar(13) + BEAT * 2, 81],
    [bar(13) + BEAT * 3, 78],
  ];
  for (const [f, midi] of hook) epiano(out, atFrame(f), midi, 0.7, 0.07, 0.2, 0.6);
}

/** Bars 14–16: two tools. The drums leave; a heartbeat and the keys remain. */
function breathe(out: Bus): void {
  [Gmaj9, Asus, Bm9].forEach((c, i) => {
    const at = bar(14 + i);
    pad(out, atFrame(at), sec(BAR), c.pad, { gain: 0.04, attack: 0.5, cutoff: 1000 });
    bass(out, atFrame(at), c.root < 33 ? c.root + 12 : c.root, sec(BAR * 0.8), 0.12);
    for (let b = 0; b < 4; b++) {
      if (b % 2 === 0) kick(out, atFrame(at + b * BEAT), 0.13);
      shaker(out, atFrame(at + (b + 0.5) * BEAT), 0.035, 0.3, 1400 + i * 4 + b);
    }
    c.keys.forEach((midi, k) => epiano(out, atFrame(at + k * BEAT * 0.5), midi + (i === 2 ? 12 : 0), 1.6, 0.06, -0.4 + k * 0.2, 0.65));
  });
  // The two tiles: two notes, one per tool.
  epiano(out, atFrame(bar(15) + BEAT * 2), 81, 1.2, 0.07, -0.4, 0.6);
  epiano(out, atFrame(bar(15) + BEAT * 3), 85, 1.2, 0.07, 0.4, 0.6);
}

/** Bar 17 up to the stop: the request races towards the gate. */
function approach(out: Bus): void {
  const at = sceneSpec("gate").from;
  pad(out, atFrame(at), sec(GATE_STOP - at), Asus.pad, { gain: 0.05, attack: 0.15, release: 0.05, cutoff: 1800 });
  bass(out, atFrame(at), Asus.root, sec(GATE_STOP - at), 0.18);
  kick(out, atFrame(at), 0.4);
  for (let i = 0; i < 6; i++) pluck(out, atFrame(at + i * (BEAT / 6)), Asus.keys[i % 5]! + 12, 0.03 + i * 0.006, i % 2 ? 0.4 : -0.4, 2400);
}

/** Frames 2440 to the tap: a held tone, and once the phone is up a slow heartbeat that leans in. */
function waiting(out: Bus): void {
  const seconds = sec(TAP - GATE_STOP);
  for (const [midi, level, pan] of [
    [57, 1, -0.2],
    [64, 0.55, 0.25],
    [45, 0.7, 0],
  ] as const) {
    const f = hz(midi);
    voice(out, atFrame(GATE_STOP), seconds + 0.3, { gain: 0.028 * level, pan, send: 0.5 }, (t) => {
      const fade = Math.min(1, t / 1.2) * Math.min(1, Math.max(0, seconds + 0.3 - t) / 0.3);
      return (Math.sin(TAU * f * t) + 0.3 * Math.sin(TAU * f * 1.003 * t)) * fade * (1 + 0.15 * Math.sin(TAU * 0.33 * t));
    });
  }
  for (let f = bar(20), i = 0; f < TAP - BEAT / 2; f += BEAT, i++) {
    kick(out, atFrame(f), 0.07 + i * 0.012);
    if (i % 2 === 1) epiano(out, atFrame(f), 69 + (i > 3 ? 2 : 0), 0.8, 0.02 + i * 0.003, 0.2, 0.6);
  }
  // A reverse swell that lands on the tap.
  const n = noise(2990);
  const lp = biquad("lp", 500);
  const swell = sec(2 * BEAT);
  let k = 0;
  voice(out, atFrame(TAP) - Math.round(swell * SR), swell, { gain: 0.09, send: 0.5 }, (t) => {
    const x = t / swell;
    if (k++ % 64 === 0) lp.set(300 + 2600 * x * x, 0.8);
    return lp.run(n()) * x ** 3;
  });
}

/** The tap: a soft wide hit, then the full band on the next downbeat. */
function release(out: Bus): void {
  kick(out, atFrame(TAP), 0.55);
  bass(out, atFrame(TAP), 38, sec(BAR * 0.95), 0.2);
  pad(out, atFrame(TAP), sec(BAR), [50, 57, 62, 66, 69], { gain: 0.045, attack: 0.02, release: 0.9, cutoff: 2000, send: 0.7 });
  Dmaj9.keys.forEach((midi, k) => epiano(out, atFrame(TAP) + k * 700, midi + 12, 2, 0.065, -0.5 + k * 0.25, 0.6));
  grooveBar(out, 21, { chord: Dmaj9, level: 3 });
}

/** Bars 22–24: fixed, tested, committed. */
function resolve(out: Bus): void {
  grooveBar(out, 22, { chord: Gmaj9, level: 2 });
  grooveBar(out, 23, { chord: Asus, level: 1 });
  grooveBar(out, 24, { chord: Dmaj9, level: 1 });
  const melody: readonly (readonly [number, number, number])[] = [
    [bar(22), 78, 1.2],
    [bar(22) + BEAT * 2, 74, 1],
    [bar(22) + BEAT * 3, 76, 1],
    [bar(23), 76, 1.2],
    [bar(23) + BEAT * 2, 74, 0.8],
    [bar(23) + BEAT * 3, 73, 0.9],
    [bar(24), 74, 2.2],
    [bar(24) + BEAT * 2, 78, 1.8],
  ];
  for (const [f, midi, len] of melody) epiano(out, atFrame(f), midi, len, 0.085, 0.1, 0.55);
}

/** Bars 25–26: four beat cuts, each accented. */
function drive(out: Bus): void {
  const chords = [Bm9, Gmaj9, Em9, Asus];
  chords.forEach((c, i) => {
    const at = sceneSpec("anywhere").from + i * 75;
    kick(out, atFrame(at), 0.46);
    kick(out, atFrame(at + BEAT), 0.34);
    rim(out, atFrame(at + BEAT), 0.09, 0.15, 2500 + i, 0.35);
    pad(out, atFrame(at), sec(70), c.pad, { gain: 0.036, attack: 0.02, release: 0.3, cutoff: 1900 });
    c.keys.slice(1).forEach((midi, k) => epiano(out, atFrame(at) + k * 300, midi + 12, 0.55, 0.06, -0.45 + k * 0.3, 0.45));
    const root = c.root < 33 ? c.root + 12 : c.root;
    bass(out, atFrame(at), root, sec(BEAT * 0.7), 0.2);
    bass(out, atFrame(at + BEAT), root, sec(BEAT * 0.35), 0.16);
    bass(out, atFrame(at + BEAT * 1.5), root + 12, sec(BEAT * 0.35), 0.11);
    for (let s = 0; s < 8; s++) {
      shaker(out, atFrame(at + (s * BEAT) / 4), s % 4 === 2 ? 0.085 : 0.04, s % 2 ? 0.45 : 0.25, 2600 + i * 8 + s);
      pluck(out, atFrame(at + (s * BEAT) / 4), c.keys[(s * 2) % 5]! + 12, 0.022 + s * 0.002, s % 2 ? 0.55 : -0.55, 2300);
    }
  });
}

/** Bars 27–30: one D chord, left to ring under the signature. */
function ending(out: Bus): void {
  const at = sceneSpec("lockup").from;
  kick(out, atFrame(at), 0.42);
  bass(out, atFrame(at), 38, sec(BAR * 2.6), 0.14);
  pad(out, atFrame(at), sec(BAR * 2.9), [50, 57, 62, 64, 66], { gain: 0.032, attack: 0.08, release: 2.4, cutoff: 1300, send: 0.65 });
  [50, 57, 64, 66, 69].forEach((midi, k) => epiano(out, atFrame(at) + k * 2400, midi, 3.2, 0.06, -0.4 + k * 0.2, 0.7));
  // A last quiet answer to the signature, high in the reverb.
  epiano(out, atFrame(bar(29)), 81, 2.4, 0.028, 0.35, 0.9);
  epiano(out, atFrame(bar(29) + BEAT * 2), 74, 2.6, 0.032, -0.3, 0.9);
}

export interface Score {
  /** Everything that obeys the two silences. */
  band: Bus;
  /** What is left sounding inside them: the breath and the held tone. */
  quiet: Bus;
}

export function composeScore(): Score {
  const band = bus();
  const quiet = bus();
  tension(band);
  opening(band);
  groove(band);
  breathe(band);
  approach(band);
  release(band);
  resolve(band);
  drive(band);
  ending(band);
  breath(quiet, atFrame(CUT + 14), sec(122), 0.11);
  waiting(quiet);
  return { band, quiet };
}

/** Closes the band (dry and reverb alike) for the two silences. */
export function silences(signal: Parameters<typeof automate>[0]): void {
  automate(signal, [
    [0, 1],
    [CUT - 3, 1],
    [CUT + 3, 0],
    [bar(4) - 1, 0],
    [bar(4), 1],
    [GATE_STOP - 1, 1],
    [GATE_STOP + 8, 0],
    [TAP - 2, 0],
    [TAP, 1],
  ]);
}
