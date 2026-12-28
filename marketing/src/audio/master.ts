/** Mastering: rumble and fizz filters, loudness to target (ITU-R BS.1770), true-peak limiter, 24-bit WAV. */
import { writeFileSync } from "node:fs";
import { biquad, LENGTH, SR, type Stereo } from "./dsp.ts";

export function bandLimit(s: Stereo, lowHz: number, highHz: number): void {
  for (const data of [s.l, s.r]) {
    const hp = biquad("hp", lowHz);
    const lp = biquad("lp", highHz);
    for (let i = 0; i < data.length; i++) data[i] = lp.run(hp.run(data[i]!));
  }
}

/** The BS.1770 K-weighting at 48 kHz. */
function kWeighted(data: Float32Array): Float64Array {
  const out = new Float64Array(data.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  let w1 = 0;
  let w2 = 0;
  for (let i = 0; i < data.length; i++) {
    const x = data[i]!;
    const y = 1.53512485958697 * x - 2.69169618940638 * x1 + 1.19839281085285 * x2 + 1.69065929318241 * y1 - 0.73248077421585 * y2;
    const z = y - 2 * y1 + y2 + 1.99004745483398 * w1 - 0.99007225036621 * w2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    w2 = w1;
    w1 = z;
    out[i] = z;
  }
  return out;
}

export function loudness(s: Stereo): number {
  const l = kWeighted(s.l);
  const r = kWeighted(s.r);
  const block = 0.4 * SR;
  const hop = 0.1 * SR;
  const powers: number[] = [];
  for (let start = 0; start + block <= l.length; start += hop) {
    let sum = 0;
    for (let i = start; i < start + block; i++) sum += l[i]! * l[i]! + r[i]! * r[i]!;
    powers.push(sum / block);
  }
  const lufs = (p: number) => -0.691 + 10 * Math.log10(p);
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  const audible = powers.filter((p) => lufs(p) > -70);
  const gate = lufs(mean(audible)) - 10;
  return lufs(mean(audible.filter((p) => lufs(p) > gate)));
}

/** Per-sample true peak of both channels, by 4× windowed-sinc interpolation. */
function truePeaks(s: Stereo): Float32Array {
  const TAPS = 16;
  const phases = [0.25, 0.5, 0.75].map((frac) => {
    const h = new Float64Array(TAPS);
    let sum = 0;
    for (let k = 0; k < TAPS; k++) {
      const x = k - (TAPS / 2 - 1) - frac;
      h[k] = (Math.sin(Math.PI * x) / (Math.PI * x)) * (0.5 + 0.5 * Math.cos((Math.PI * x) / (TAPS / 2)));
      sum += h[k]!;
    }
    return h.map((v) => v / sum);
  });
  const peaks = new Float32Array(LENGTH);
  for (const data of [s.l, s.r]) {
    for (let i = 0; i < LENGTH; i++) {
      let peak = Math.abs(data[i]!);
      if (i >= TAPS / 2 - 1 && i + TAPS / 2 < LENGTH) {
        for (const h of phases) {
          let v = 0;
          for (let k = 0; k < TAPS; k++) v += h[k]! * data[i - (TAPS / 2 - 1) + k]!;
          peak = Math.max(peak, Math.abs(v));
        }
      }
      if (peak > peaks[i]!) peaks[i] = peak;
    }
  }
  return peaks;
}

/** Look-ahead limiter: the gain is already down when a peak arrives and recovers slowly. */
export function limit(s: Stereo, ceilingDb: number): number {
  const ceiling = 10 ** (ceilingDb / 20);
  const peaks = truePeaks(s);
  const look = Math.round(0.004 * SR);
  const need = new Float32Array(LENGTH);
  for (let i = 0; i < LENGTH; i++) need[i] = peaks[i]! > ceiling ? ceiling / peaks[i]! : 1;
  // Sliding minimum over [i, i + look] with a monotonic queue.
  const held = new Float32Array(LENGTH);
  const queue = new Int32Array(LENGTH);
  let head = 0;
  let tail = 0;
  let next = 0;
  for (let i = 0; i < LENGTH; i++) {
    for (; next < LENGTH && next <= i + look; next++) {
      while (tail > head && need[queue[tail - 1]!]! >= need[next]!) tail--;
      queue[tail++] = next;
    }
    while (queue[head]! < i) head++;
    held[i] = need[queue[head]!]!;
  }
  const releaseStep = 1 - Math.exp(-1 / (0.12 * SR));
  let release = 1;
  let window = look;
  let deepest = 1;
  for (let i = 0; i < LENGTH; i++) {
    release = Math.min(held[i]!, release + (1 - release) * releaseStep);
    // Moving average of the held gain: a linear attack that still reaches the minimum in time.
    need[i] = release;
    window += release - (i >= look ? need[i - look]! : 1);
    const g = window / look;
    s.l[i]! *= g;
    s.r[i]! *= g;
    deepest = Math.min(deepest, g);
  }
  return 20 * Math.log10(deepest);
}

export function peakDb(s: Stereo): number {
  let max = 0;
  for (const p of truePeaks(s)) max = Math.max(max, p);
  return 20 * Math.log10(max);
}

export function writeWav(path: string, s: Stereo): void {
  const bytes = s.l.length * 6;
  const buf = Buffer.alloc(44 + bytes);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + bytes, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 6, 28);
  buf.writeUInt16LE(6, 32);
  buf.writeUInt16LE(24, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(bytes, 40);
  let o = 44;
  for (let i = 0; i < s.l.length; i++) {
    for (const data of [s.l, s.r]) {
      o = buf.writeIntLE(Math.round(Math.max(-1, Math.min(1, data[i]!)) * 8388607), o, 3);
    }
  }
  writeFileSync(path, buf);
}
