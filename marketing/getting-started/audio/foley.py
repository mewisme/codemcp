"""The unpitched half of the effects: wood, felt, paper and the small room around them.

Contacts come from recorded wood and drum skin, made smaller and shorter. Every function returns a short stereo
array that starts at the contact and peaks at 1; the caller sets the level.
"""

from functools import cache
from math import gcd

import numpy as np
from common import SR, Array, bandpass, bell_eq, highpass, lowpass
from scipy.signal import oaconvolve, resample_poly

WOOD = "VSCO 1 Percussion/varWood"
Rng = np.random.Generator


def peak1(x: Array) -> Array:
    return x / max(float(np.abs(x).max()), 1e-9)


def layers(*parts: tuple[float, float, Array]) -> Array:
    """Sum of (start in seconds, gain, sound)."""
    spans = [(round(at * SR), gain, x) for at, gain, x in parts]
    out = np.zeros((max(a + len(x) for a, _, x in spans), 2), np.float32)
    for a, gain, x in spans:
        out[a : a + len(x)] += x * gain
    return out


@cache
def recording(path: str) -> Array:
    """One recorded hit, trimmed to its onset and peak-normalised."""
    from fetch_samples import SAMPLES
    from sampler import read_sample

    rate, x = read_sample(SAMPLES / path)
    loud = np.abs(x).max(axis=1)
    x = x[max(0, int(np.argmax(loud > 0.2 * loud.max())) - rate // 1000) :]
    if rate != SR:
        g = gcd(rate, SR)
        x = resample_poly(x, SR // g, rate // g, axis=0)
    x = x.astype(np.float32)
    x[:24] *= np.linspace(0, 1, 24, dtype=np.float32)[:, None]
    return peak1(x)


def struck(path: str, ratio: float, seconds: float, decay: float) -> Array:
    """A recording with pitch and length changed together, as if the object were smaller, and damped at once."""
    x = recording(path)
    n = min(round(seconds * SR), int((len(x) - 1) / ratio))
    t = np.arange(n) * ratio
    out = np.stack([np.interp(t, np.arange(len(x)), x[:, c]) for c in range(2)], axis=1).astype(np.float32)
    out *= _decay(n, decay)
    out[-48:] *= np.linspace(1, 0, 48, dtype=np.float32)[:, None]
    return peak1(out)


def _decay(n: int, seconds: float) -> Array:
    return np.exp(-np.arange(n, dtype=np.float32) / (seconds * SR))[:, None]


def grit(seconds: float, lo: float, hi: float, decay: float, rng: Rng) -> Array:
    """The noise of two surfaces meeting."""
    x = bandpass(rng.standard_normal((round(seconds * SR), 2)), lo, hi)
    x = x * 0.6 + x.mean(axis=1, keepdims=True) * 0.7
    x *= _decay(len(x), decay)
    x[:12] *= np.linspace(0, 1, 12, dtype=np.float32)[:, None]
    return peak1(x)


# --- the hand ----------------------------------------------------------------------------------------


def click(rng: Rng) -> Array:
    """A mouse button: the press, then a lighter and slightly brighter release 4 to 6 frames later."""
    size = rng.uniform(1.25, 1.55)

    def contact(ratio: float) -> Array:
        wood = struck(f"{WOOD}/wood_click_pp_{rng.integers(1, 4)}.wav", ratio, 0.030, rng.uniform(0.0035, 0.0055))
        return layers((0, 0.75, wood), (0, rng.uniform(0.25, 0.4), grit(0.008, 1300, 5200, 0.0009, rng)))

    x = layers((0, 1.0, contact(size)), (rng.uniform(4, 6) / 60, rng.uniform(0.32, 0.46), contact(size * 1.15)))
    return peak1(lowpass(x, 6500))


def key(rng: Rng, space: bool) -> Array:
    """A laptop key: a dull cap on a rubber dome, over in 40 ms, then a faint return."""
    drum, take = rng.integers(0, 3), rng.integers(1, 5)
    ratio = rng.uniform(1.3, 1.8) * (0.72 if space else 1)
    cap = struck(f"{WOOD}/log_drum/slitdrum{drum}_ppp_{take}.wav", ratio, 0.05, 0.015 if space else 0.010)
    tap = grit(0.012, rng.uniform(1000, 1600), rng.uniform(3000, 5000), rng.uniform(0.0012, 0.0022), rng)
    back = grit(0.010, 1500, 4600, 0.0010, rng)
    x = layers((0, 0.7, cap), (0, rng.uniform(0.35, 0.65), tap), (rng.uniform(0.045, 0.070), rng.uniform(0.14, 0.24), back))
    # The body of the cap would hide under the music, the tap around 2 kHz does not. Higher up it would be harsh.
    return peak1(bell_eq(highpass(lowpass(x, rng.uniform(3600, 4600)), 380, 1), 2100, 5, 0.8))


def toggle(rng: Rng) -> Array:
    """A small switch in a wooden plate: it gives way, then it seats."""
    first = struck(f"{WOOD}/wood_click_pp_{rng.integers(1, 4)}.wav", rng.uniform(1.35, 1.5), 0.03, 0.004)
    seat = struck(f"{WOOD}/log_drum/slitdrum3_p_{rng.integers(1, 5)}.wav", rng.uniform(1.7, 2.0), 0.06, 0.013)
    edge = grit(0.010, 1000, 4200, 0.0014, rng)
    gap = rng.uniform(0.042, 0.056)
    return peak1(bell_eq(lowpass(layers((0, 0.6, first), (gap, 1.0, seat), (gap, 0.4, edge)), 5000), 2200, 6, 0.8))


def latch(rng: Rng) -> Array:
    """Two parts that fit: one soft wooden contact."""
    x = struck(f"{WOOD}/log_drum/slitdrum1_mp_{rng.integers(1, 5)}.wav", rng.uniform(1.3, 1.5), 0.07, 0.014)
    return peak1(lowpass(x, 2800))


def tick(rng: Rng) -> Array:
    """Wood on paper, very small."""
    x = struck(f"{WOOD}/wood_click_pp_{rng.integers(1, 4)}.wav", rng.uniform(1.25, 1.45), 0.05, 0.007)
    return peak1(bell_eq(lowpass(layers((0, 1.0, x), (0, 0.35, grit(0.03, 900, 3800, 0.006, rng))), 4800), 2400, 5, 0.8))


def felt(rng: Rng) -> Array:
    """A padded thump from a softly struck drum skin."""
    x = struck(f"Percussion/BDrumNewhit_v1_rr{rng.integers(1, 3)}_Sum.wav", rng.uniform(1.5, 1.7), 0.25, 0.05)
    return peak1(highpass(lowpass(x, 420), 70))


def bar(midi: int, ring: float, rng: Rng) -> Array:
    """A small wooden bar on a felt rail, tuned like a marimba: its overtones are two octaves and more above."""
    n = round((ring + 0.15) * SR)
    t = np.arange(n, dtype=np.float32) / SR
    hz = 440 * 2 ** ((midi - 69) / 12)
    x = np.zeros((n, 2), np.float32)
    for ratio, level, decay in ((1.0, 1.0, 0.16), (3.95, 0.22, 0.035), (9.4, 0.05, 0.012)):
        for c in range(2):
            x[:, c] += level * np.sin(2 * np.pi * hz * ratio * t + rng.uniform(0, 0.4)) * np.exp(-t / decay)
    x[:96] *= (np.sin(np.linspace(0, np.pi / 2, 96, dtype=np.float32)) ** 2)[:, None]
    x[-480:] *= np.linspace(1, 0, 480, dtype=np.float32)[:, None]
    return peak1(layers((0, 1.0, peak1(x)), (0, 0.28, latch(rng))))


def drawn_in(x: Array, start: float, end: float, seconds: float) -> Array:
    """Moves a sound from one place to another, -1 left to 1 right, then leaves it there."""
    t = np.minimum(np.arange(len(x), dtype=np.float32) / max(seconds * SR, 1), 1)
    angle = (start + (end - start) * t + 1) * np.float32(np.pi / 4)
    return x * np.stack([np.cos(angle), np.sin(angle)], axis=1) * np.float32(np.sqrt(2))


# --- paper and air -----------------------------------------------------------------------------------


def paper(seconds: float, rng: Rng, lo: float = 260, hi: float = 1700) -> Array:
    """Cloth or paper shifting: many tiny frictions in a fixed dark band.

    The density is random but has no direction, and it starts promptly and thins out, because noise that swells
    or is swept is heard as a whoosh.
    """
    n = round(seconds * SR)
    x = bandpass(rng.standard_normal((n, 2)), lo, hi, 1)
    x = x * 0.75 + x.mean(axis=1, keepdims=True) * 0.5
    hits = np.zeros(n, np.float32)
    count = round(seconds * 130)
    hits[rng.integers(0, n, count)] = rng.gamma(1.5, 1.0, count)
    grain = oaconvolve(hits, np.exp(-np.arange(round(0.05 * SR)) / (0.009 * SR)))[:n]
    # The steps of the grain are smoothed so that no single friction ticks.
    grain = lowpass((0.45 * grain.mean() + grain)[:, None], 90, 1)
    rise, fall = round(0.03 * SR), round(0.45 * n)
    shape = np.ones(n, np.float32)
    shape[:rise] = np.sin(np.linspace(0, np.pi / 2, rise)) ** 2
    shape[-fall:] = np.cos(np.linspace(0, np.pi / 2, fall)) ** 2
    return peak1((x * grain * shape[:, None]).astype(np.float32))


# --- the room ----------------------------------------------------------------------------------------


@cache
def _room(tail: bool) -> Array:
    """Impulse response without the direct sound: six early reflections, and for tones a dark tail of 1.8 s."""
    rng = np.random.default_rng(611)
    early = np.zeros((round(0.05 * SR), 2), np.float32)
    for c, taps in enumerate(((5.3, 8.9, 13.1, 18.7, 24.1, 31.0), (6.1, 9.7, 12.2, 19.9, 26.3, 29.4))):
        for k, ms in enumerate(taps):
            early[round(ms * SR / 1000), c] = (-1) ** (k // 2) * 0.17 * 0.8**k
    early = highpass(lowpass(early, 3800, 1), 160, 1)
    if not tail:
        return early
    n = round(1.8 * SR)
    noise = rng.standard_normal((n, 2)).astype(np.float32) * np.exp(-6.91 * np.arange(n, dtype=np.float32) / n)[:, None]
    noise = highpass(lowpass(noise, 1900, 1), 200)
    rise = round(0.03 * SR)
    noise[:rise] *= np.linspace(0, 1, rise, dtype=np.float32)[:, None]
    noise[-SR // 10 :] *= np.linspace(1, 0, SR // 10, dtype=np.float32)[:, None]
    noise *= 0.17 / np.sqrt((noise**2).sum(axis=0))
    return layers((0, 1.0, early), (0.022, 1.0, noise))


def in_room(x: Array, tail: bool) -> Array:
    ir = _room(tail)
    wet = oaconvolve(x.mean(axis=1, keepdims=True) * 0.5 + x * 0.5, ir, axes=0).astype(np.float32)
    wet[: len(x)] += x
    return wet
