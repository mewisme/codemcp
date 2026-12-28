/** One renderer per CueKind. Pitched effects stay inside D major (the error leans on its flat second). */
import type { Cue, CueKind } from "../timeline/cue.ts";
import { atFrame, biquad, hz, noise, prng, SPF, SR, TAU, voice, type Bus } from "./dsp.ts";
import { epiano } from "./instruments.ts";

interface Hit {
  out: Bus;
  /** First sample. */
  at: number;
  gain: number;
  pan: number;
  /** Length in seconds for the stretched kinds. */
  seconds: number;
  seed: number;
}

/** A sine that glides from `from` to `to` Hz and decays. */
function tone(h: Hit, delay: number, from: number, to: number, decay: number, level: number, send = 0.25): void {
  const glide = 30;
  voice(h.out, h.at + Math.round(delay * SR), decay * 6, { gain: h.gain * level, pan: h.pan, send }, (t) => {
    const phase = TAU * (to * t + ((from - to) / glide) * (1 - Math.exp(-t * glide)));
    return Math.sin(phase) * Math.min(1, t / 0.0025) * Math.exp(-t / decay);
  });
}

/** A decaying burst of filtered noise. */
function burst(h: Hit, delay: number, type: "lp" | "hp" | "bp", freq: number, q: number, decay: number, level: number, send = 0.1): void {
  const n = noise(h.seed + Math.round(delay * 1000) + Math.round(freq));
  const filter = biquad(type, freq, q);
  voice(h.out, h.at + Math.round(delay * SR), decay * 6, { gain: h.gain * level, pan: h.pan, send }, (t) => {
    return filter.run(n()) * Math.min(1, t / 0.0008) * Math.exp(-t / decay);
  });
}

/** Noise through a moving filter over the cue's length. */
function sweep(
  h: Hit,
  type: "lp" | "bp",
  q: number,
  freq: (x: number) => number,
  amp: (x: number) => number,
  level: number,
  panFrom: number,
  panTo: number,
): void {
  // Two decorrelated halves; the pan travels by cross-fading between them.
  for (const [side, pan] of [
    [0, panFrom],
    [1, panTo],
  ] as const) {
    const n = noise(h.seed * 3 + side);
    const filter = biquad(type, freq(0), q);
    let i = 0;
    voice(h.out, h.at, h.seconds, { gain: h.gain * level, pan: Math.max(-1, Math.min(1, pan + h.pan)), send: 0.3 }, (t) => {
      const x = t / h.seconds;
      if (i++ % 48 === 0) filter.set(freq(x), q);
      return filter.run(n()) * amp(x) * (side === 0 ? 1 - x : x);
    });
  }
}

function keystroke(h: Hit, delay: number, level: number, variation: number): void {
  burst(h, delay, "bp", 2600 + variation * 900, 1.4, 0.006, 0.3 * level, 0.08);
  burst(h, delay + 0.001, "lp", 700, 0.8, 0.012, 0.22 * level, 0.08);
  tone(h, delay, 230 + variation * 40, 165 + variation * 30, 0.014, 0.09 * level, 0.08);
}

const RENDER: Record<CueKind, (h: Hit) => void> = {
  key: (h) => keystroke(h, 0, 1, prng(h.seed)()),
  keyHeavy: (h) => {
    keystroke(h, 0, 1.6, 0);
    tone(h, 0, 150, 58, 0.07, 0.42, 0.15);
    burst(h, 0.045, "bp", 1900, 1.6, 0.008, 0.16);
  },
  typing: (h) => {
    const r = prng(h.seed);
    for (let t = 0; t < h.seconds; t += 0.062 + r() * 0.05) keystroke(h, t, 0.45 + r() * 0.25, r());
  },
  click: (h) => {
    burst(h, 0, "bp", 3200, 1.8, 0.004, 0.34);
    tone(h, 0, 1200, 880, 0.008, 0.08);
    burst(h, 0.062, "bp", 2400, 1.8, 0.003, 0.18);
  },
  tick: (h) => tone(h, 0, hz(93), hz(93), 0.018, 0.075, 0.35),
  pop: (h) => {
    tone(h, 0, hz(62), hz(74), 0.05, 0.16, 0.35);
    burst(h, 0, "bp", 1800, 1, 0.005, 0.08);
  },
  send: (h) => {
    sweep({ ...h, seconds: 0.32 }, "bp", 1.4, (x) => 500 + 3200 * x * x, (x) => Math.sin(Math.PI * x) ** 2, 0.2, 0, 0.3);
    tone(h, 0.04, hz(81), hz(81), 0.09, 0.07, 0.5);
    tone(h, 0.11, hz(86), hz(86), 0.14, 0.07, 0.5);
  },
  whoosh: (h) =>
    sweep(h, "bp", 0.9, (x) => 220 + 1900 * Math.sin(Math.PI * x) ** 2, (x) => Math.sin(Math.PI * x ** 0.8) ** 2, 0.3, -0.6, 0.6),
  riser: (h) => {
    sweep(h, "bp", 1.2, (x) => 260 + 3400 * x * x, (x) => x * x * Math.min(1, (1 - x) * 30), 0.3, -0.4, 0.4);
    let phase = 0;
    voice(h.out, h.at, h.seconds, { gain: h.gain * 0.07, pan: h.pan, send: 0.3 }, (t) => {
      const x = t / h.seconds;
      phase += (TAU * hz(50 + 12 * x * x)) / SR;
      return (Math.sin(phase) + 0.3 * Math.sin(2 * phase)) * x * x * Math.min(1, (1 - x) * 30);
    });
  },
  impact: (h) => {
    tone(h, 0, 95, hz(26), 0.22, 0.34, 0.12);
    burst(h, 0, "lp", 420, 0.7, 0.05, 0.34, 0.35);
    burst(h, 0, "bp", 1500, 0.8, 0.02, 0.09, 0.5);
  },
  error: (h) => {
    for (const [delay, midi] of [
      [0, 51],
      [0.13, 50],
    ] as const) {
      tone(h, delay, hz(midi), hz(midi), 0.075, 0.2);
      tone(h, delay, hz(midi + 13), hz(midi + 13), 0.05, 0.06);
      burst(h, delay, "lp", 500, 0.7, 0.012, 0.14);
    }
  },
  success: (h) => {
    [74, 78, 81].forEach((midi, i) => epiano(h.out, h.at + Math.round(i * 0.085 * SR), midi, 0.9, 0.11 * h.gain, h.pan, 0.55));
  },
  notify: (h) => {
    for (const [delay, midi] of [
      [0, 81],
      [0.14, 86],
      [0.42, 81],
      [0.56, 86],
    ] as const) {
      tone(h, delay, hz(midi), hz(midi), 0.11, delay > 0.3 ? 0.07 : 0.12, 0.45);
      tone(h, delay, hz(midi) * 2.76, hz(midi) * 2.76, 0.025, 0.018, 0.45);
    }
  },
  stamp: (h) => {
    tone(h, 0, 160, 62, 0.08, 0.45);
    burst(h, 0, "lp", 900, 0.8, 0.02, 0.4, 0.35);
    burst(h, 0.012, "bp", 2900, 6, 0.02, 0.14, 0.45);
    tone(h, 0.02, hz(86), hz(86), 0.12, 0.035, 0.6);
  },
  scan: (h) => {
    sweep(h, "bp", 5, (x) => 700 + 2600 * x, (x) => Math.sin(Math.PI * x) ** 0.8, 0.16, -0.7, 0.7);
    const scale = [74, 76, 78, 81, 83, 86, 88, 90];
    const steps = Math.max(2, Math.round(h.seconds / 0.09));
    for (let i = 0; i < steps; i++) {
      const midi = scale[i % scale.length]!;
      tone({ ...h, pan: -0.6 + (1.2 * i) / (steps - 1) }, (i * h.seconds) / steps, hz(midi), hz(midi), 0.02, 0.035, 0.5);
    }
  },
  /** The signature: A – E – F#, settling on a D chord it never needed to state. */
  sonic: (h) => {
    const step = Math.round((18.75 / 60) * SR);
    for (const [i, midi] of [69, 76, 78].entries()) {
      const at = h.at + i * step;
      const long = i === 2 ? 4.5 : 1.6;
      epiano(h.out, at, midi, long, 0.2 * h.gain, h.pan + (i - 1) * 0.15, 0.7);
      epiano(h.out, at, midi - 12, long, 0.09 * h.gain, h.pan, 0.5);
      tone({ ...h, at }, 0, hz(midi + 12), hz(midi + 12), long * 0.22, 0.035, 0.8);
    }
    tone({ ...h, at: h.at + 2 * step }, 0, hz(38), hz(38), 0.8, 0.11, 0.2);
  },
};

/** Default lengths, in frames, of the kinds that stretch. */
const DEFAULT_DUR: Partial<Record<CueKind, number>> = { typing: 60, whoosh: 36, riser: 150, scan: 45 };

/** `frame` is the cue's position on the film timeline. */
export function renderCue(out: Bus, cue: Cue, frame: number, index: number): void {
  RENDER[cue.kind]({
    out,
    at: atFrame(frame),
    gain: cue.gain ?? 1,
    pan: cue.pan ?? 0,
    seconds: ((cue.dur ?? DEFAULT_DUR[cue.kind] ?? 0) * SPF) / SR,
    seed: Math.round(frame) * 31 + index + 1,
  });
}
