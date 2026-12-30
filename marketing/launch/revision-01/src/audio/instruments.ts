/** The band: warm pad, felt FM electric piano, sub bass, soft kick, shaker, rim and pluck. */
import { biquad, hz, noise, TAU, voice, type Bus } from "./dsp.ts";

/** A band-limited soft saw (10 harmonics, 1/k^1.6): warm, no aliasing in the pad's range. */
const TABLE_SIZE = 4096;
const SOFT_SAW = (() => {
  const t = new Float32Array(TABLE_SIZE + 1);
  for (let i = 0; i <= TABLE_SIZE; i++) {
    for (let k = 1; k <= 10; k++) t[i]! += Math.sin((TAU * k * i) / TABLE_SIZE) / k ** 1.6;
    t[i]! *= 0.6;
  }
  return t;
})();

const saw = (phase: number): number => {
  const x = (phase - Math.floor(phase)) * TABLE_SIZE;
  const i = x | 0;
  return SOFT_SAW[i]! + (SOFT_SAW[i + 1]! - SOFT_SAW[i]!) * (x - i);
};

const env = (t: number, len: number, attack: number, release: number): number => {
  const a = t < attack ? 0.5 - 0.5 * Math.cos((Math.PI * t) / attack) : 1;
  const r = t > len ? Math.max(0, 1 - (t - len) / release) ** 2 : 1;
  return a * r;
};

export interface PadOptions {
  gain: number;
  attack?: number;
  release?: number;
  /** Low-pass corner in Hz. */
  cutoff?: number;
  send?: number;
}

/** One chord held for `len` seconds: two detuned oscillators per note, spread left and right. */
export function pad(out: Bus, start: number, len: number, notes: readonly number[], o: PadOptions): void {
  const attack = o.attack ?? 0.6;
  const release = o.release ?? 1.2;
  const cutoff = o.cutoff ?? 1100;
  notes.forEach((midi, n) => {
    for (const side of [-1, 1]) {
      const f = hz(midi) * (1 + side * 0.0028);
      const lp = biquad("lp", cutoff, 0.6);
      const offset = (n * 0.37 + (side + 1) * 0.21) % 1;
      voice(out, start, len + release, { gain: o.gain, pan: side * 0.55, send: o.send ?? 0.45 }, (t) => {
        const breathe = 1 + 0.08 * Math.sin(TAU * (0.21 + n * 0.03) * t + n);
        return lp.run(saw(f * t + offset)) * env(t, len, attack, release) * breathe;
      });
    }
  });
}

/** Felt electric piano: 1:1 FM with a falling index, a faint tine partial and a soft hammer. */
export function epiano(out: Bus, start: number, midi: number, len: number, gain: number, pan = 0, send = 0.35): void {
  const f = hz(midi);
  const decay = 2.2 * 2 ** ((60 - midi) / 24);
  const bright = Math.min(1, 420 / f) * 0.9 + 0.35;
  voice(out, start, len + 0.35, { gain, pan, send }, (t) => {
    const w = TAU * f * t;
    const index = bright * (0.25 + 1.1 * Math.exp(-t * 7));
    const body = Math.sin(w + index * Math.sin(w));
    const tine = 0.07 * Math.sin(w * 7.01) * Math.exp(-t * 18);
    const attack = Math.min(1, t / 0.006);
    const release = t > len ? Math.exp(-(t - len) * 12) : 1;
    return (body + tine) * attack * release * Math.exp(-t / decay);
  });
}

export function bass(out: Bus, start: number, midi: number, len: number, gain: number): void {
  const f = hz(midi);
  voice(out, start, len + 0.12, { gain: gain * 0.72 }, (t) => {
    const w = TAU * f * t;
    const s = Math.sin(w) + 0.22 * Math.sin(2 * w) * Math.exp(-t * 3) + 0.05 * Math.sin(3 * w);
    return s * env(t, len, 0.012, 0.12) * (0.75 + 0.25 * Math.exp(-t * 4));
  });
}

export function kick(out: Bus, start: number, gain: number): void {
  voice(out, start, 0.45, { gain: gain * 0.82, send: 0.03 }, (t) => {
    const phase = TAU * (46 * t + (70 / 38) * (1 - Math.exp(-t * 38)));
    return Math.sin(phase) * Math.min(1, t / 0.002) * Math.exp(-t * 11);
  });
}

export function shaker(out: Bus, start: number, gain: number, pan: number, seed: number): void {
  const n = noise(seed);
  const bp = biquad("bp", 6200, 1.1);
  voice(out, start, 0.12, { gain, pan, send: 0.12 }, (t) => bp.run(n()) * Math.min(1, t / 0.012) * Math.exp(-t * 42));
}

/** A dry wooden knock: the tense opening's percussion and the groove's backbeat. */
export function rim(out: Bus, start: number, gain: number, pan: number, seed: number, send = 0.1): void {
  const n = noise(seed);
  const bp = biquad("bp", 1700, 2.2);
  voice(out, start, 0.14, { gain, pan, send }, (t) => {
    return (bp.run(n()) * 1.6 + Math.sin(TAU * 392 * t) * 0.35) * Math.min(1, t / 0.001) * Math.exp(-t * 55);
  });
}

/** A short muted synth pluck for arpeggios. */
export function pluck(out: Bus, start: number, midi: number, gain: number, pan: number, cutoff = 1800): void {
  const f = hz(midi);
  const lp = biquad("lp", cutoff, 1.1);
  let i = 0;
  voice(out, start, 0.6, { gain, pan, send: 0.4 }, (t) => {
    if (i++ % 64 === 0) lp.set(280 + cutoff * Math.exp(-t * 11), 1.1);
    return lp.run(saw(f * t)) * Math.min(1, t / 0.004) * Math.exp(-t * 7);
  });
}

/** A low human-ish exhale: band-passed noise swelling over a barely audible D. */
export function breath(out: Bus, start: number, seconds: number, gain: number): void {
  for (const side of [-1, 1]) {
    const n = noise(71 + side);
    const bp = biquad("bp", 420, 0.9);
    voice(out, start, seconds, { gain, pan: side * 0.35, send: 0.3 }, (t) => {
      const x = t / seconds;
      const swell = Math.sin(Math.PI * Math.min(1, x ** 0.7)) ** 2;
      return (bp.run(n()) * 0.9 + 0.45 * Math.sin(TAU * hz(38) * t)) * swell;
    });
  }
}
