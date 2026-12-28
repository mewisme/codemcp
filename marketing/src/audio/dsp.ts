/** Buffers, time, noise, filters and mixing shared by the soundtrack renderer. */

export const SR = 48000;
/** Video frame rate: 75 s of picture is exactly LENGTH samples. */
export const FPS = 60;
export const SPF = SR / FPS; // 800 samples per video frame
export const LENGTH = 75 * SR;
export const TAU = Math.PI * 2;

export interface Stereo {
  l: Float32Array;
  r: Float32Array;
}

/** A dry signal and what it sends to its reverb. */
export interface Bus {
  dry: Stereo;
  send: Stereo;
}

export const stereo = (): Stereo => ({ l: new Float32Array(LENGTH), r: new Float32Array(LENGTH) });
export const bus = (): Bus => ({ dry: stereo(), send: stereo() });

export const atFrame = (frame: number): number => Math.round(frame * SPF);
export const hz = (midi: number): number => 440 * 2 ** ((midi - 69) / 12);

/** mulberry32: the only source of randomness, so renders are bit-identical. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const noise = (seed: number): (() => number) => {
  const r = prng(seed);
  return () => r() * 2 - 1;
};

/** RBJ biquad; `set` may be called again to sweep it. */
export interface Biquad {
  set(freq: number, q: number): void;
  run(x: number): number;
}

export function biquad(type: "lp" | "hp" | "bp", freq: number, q = 0.707): Biquad {
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let a1 = 0;
  let a2 = 0;
  let z1 = 0;
  let z2 = 0;
  const set = (f: number, res: number) => {
    const w = (TAU * Math.min(f, SR * 0.45)) / SR;
    const cos = Math.cos(w);
    const alpha = Math.sin(w) / (2 * res);
    const a0 = 1 + alpha;
    if (type === "lp") {
      b1 = (1 - cos) / a0;
      b0 = b2 = b1 / 2;
    } else if (type === "hp") {
      b1 = -(1 + cos) / a0;
      b0 = b2 = -b1 / 2;
    } else {
      b0 = alpha / a0;
      b1 = 0;
      b2 = -b0;
    }
    a1 = (-2 * cos) / a0;
    a2 = (1 - alpha) / a0;
  };
  set(freq, q);
  return {
    set,
    run(x) {
      const y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2;
      z2 = b2 * x - a2 * y;
      return y;
    },
  };
}

/** Where and how loud a voice lands. */
export interface Place {
  gain: number;
  pan?: number;
  /** Reverb send as a fraction of the dry level. */
  send?: number;
}

/**
 * Adds a mono voice of `seconds` to the bus. `fn` receives the time since the note start in seconds.
 * The last 4 ms are faded so no voice can click off.
 */
export function voice(out: Bus, start: number, seconds: number, place: Place, fn: (t: number) => number): void {
  const n = Math.min(Math.round(seconds * SR), LENGTH - start);
  const angle = (((place.pan ?? 0) + 1) * Math.PI) / 4;
  const gl = Math.cos(angle) * Math.SQRT2 * place.gain;
  const gr = Math.sin(angle) * Math.SQRT2 * place.gain;
  const send = place.send ?? 0;
  const fade = 0.004 * SR;
  for (let i = 0; i < n; i++) {
    let v = fn(i / SR);
    if (n - i < fade) v *= (n - i) / fade;
    const k = start + i;
    if (k < 0) continue;
    out.dry.l[k]! += v * gl;
    out.dry.r[k]! += v * gr;
    out.send.l[k]! += v * gl * send;
    out.send.r[k]! += v * gr * send;
  }
}

/** Piecewise-linear automation over video frames: [frame, value] points in ascending order. */
export function automate(signal: Stereo, points: readonly (readonly [number, number])[]): void {
  let seg = 0;
  for (let i = 0; i < LENGTH; i++) {
    const f = i / SPF;
    while (seg < points.length - 1 && f >= points[seg + 1]![0]) seg++;
    const [f0, v0] = points[seg]!;
    const next = points[seg + 1];
    const g = next && f > f0 ? v0 + ((next[1] - v0) * (f - f0)) / (next[0] - f0) : v0;
    signal.l[i]! *= g;
    signal.r[i]! *= g;
  }
}

export function mixInto(target: Stereo, source: Stereo, gain = 1): void {
  for (let i = 0; i < LENGTH; i++) {
    target.l[i]! += source.l[i]! * gain;
    target.r[i]! += source.r[i]! * gain;
  }
}
