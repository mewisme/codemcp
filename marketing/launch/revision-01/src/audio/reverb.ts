/** An 8-line feedback delay network with a Householder matrix, diffused input and damped loop. */
import { LENGTH, SR, stereo, type Stereo } from "./dsp.ts";

const LINES = [1433, 1601, 1867, 2053, 2251, 2399, 2617, 2963];
const DIFFUSERS = [142, 379, 107, 277];

export function reverb(input: Stereo, t60: number, damping = 0.45): Stereo {
  const out = stereo();
  const predelay = Math.round(0.018 * SR);
  const lines = LINES.map((n) => ({ buf: new Float32Array(n), i: 0, lp: 0, g: 10 ** ((-3 * n) / (t60 * SR)) }));
  const diffusers = DIFFUSERS.map((n) => ({ buf: new Float32Array(n), i: 0 }));
  const s = new Float64Array(LINES.length);
  const diffuse = (x: number, k: number): number => {
    const d = diffusers[k]!;
    const delayed = d.buf[d.i]!;
    const v = x + delayed * 0.6;
    d.buf[d.i] = v;
    d.i = (d.i + 1) % d.buf.length;
    return delayed - v * 0.6;
  };
  for (let i = 0; i < LENGTH; i++) {
    const j = i - predelay;
    const inL = j >= 0 ? diffuse(diffuse(input.l[j]!, 0), 1) : 0;
    const inR = j >= 0 ? diffuse(diffuse(input.r[j]!, 2), 3) : 0;
    let sum = 0;
    for (let k = 0; k < lines.length; k++) {
      const line = lines[k]!;
      // One-pole low pass in the loop: highs die first, so the tail stays soft.
      line.lp = line.buf[line.i]! * (1 - damping) + line.lp * damping;
      s[k] = line.lp;
      sum += line.lp;
    }
    const h = sum * (2 / lines.length);
    let l = 0;
    let r = 0;
    for (let k = 0; k < lines.length; k++) {
      const line = lines[k]!;
      const v = s[k]!;
      line.buf[line.i] = (v - h) * line.g + (k % 2 === 0 ? inL : inR) * 0.5;
      line.i = (line.i + 1) % line.buf.length;
      if (k % 2 === 0) l += k % 4 === 0 ? v : -v;
      else r += k % 4 === 1 ? v : -v;
    }
    out.l[i] = l * 0.5;
    out.r[i] = r * 0.5;
  }
  return out;
}
