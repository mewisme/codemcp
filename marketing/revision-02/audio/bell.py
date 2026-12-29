"""The counter bell: one small brass shell, tuned to B5, struck four times in the film.

It is a modal model and not a recording, because the same bell has to be struck again while it is
still ringing. The ratios follow a thin hemispherical shell. The second mode (2.67) lands on E7, an
octave and a fourth above the strike note, which is consonant with every harmony the bell meets.
Each mode is a pair, a fraction of a hertz apart, because no cast shell is perfectly round.
"""

import numpy as np

from clock import CUES, LENGTH, SPF, SR
from dsp import Array, bandpass

B5 = 440 * 2 ** (14 / 12)

# ratio, level, seconds to -60 dB, split of the pair in hertz
MODES = (
    (1.000, 1.000, 7.5, 0.42),
    (2.670, 0.400, 3.6, 0.90),
    (3.930, 0.050, 1.1, 1.30),
    (5.180, 0.190, 1.7, 1.70),
    (6.720, 0.030, 0.7, 2.10),
    (8.340, 0.080, 0.75, 2.60),
    (10.10, 0.018, 0.40, 3.00),
    (12.05, 0.030, 0.35, 3.40),
    (16.30, 0.012, 0.18, 4.10),
)

# cue, force, and how bright the clapper leaves it
STRIKES = (("ding1", 0.50, 0.95), ("ding2", 0.56, 1.0), ("dingOnce", 0.85, 1.0), ("dingFinal", 0.58, 0.8))


def strike(force: float, bright: float, seed: int, seconds: float) -> Array:
    """Mono pair of channels: a listener close by hears the beating of each mode from two sides."""
    rng = np.random.default_rng(seed)
    n = round(seconds * SR)
    t = np.arange(n) / SR
    out = np.zeros((n, 2))
    for i, (ratio, level, t60, split) in enumerate(MODES):
        shape = level * (1.0 if i == 0 else bright * rng.uniform(0.92, 1.08))
        decay = np.exp(-6.91 * t / t60)
        for k, detune in enumerate((-split / 2, split / 2)):
            hz = B5 * ratio + detune
            wave = np.sin(2 * np.pi * hz * t + (0.0 if k == 0 else 0.5)) * decay * shape
            out[:, 0] += wave * (0.62 if k == 0 else 0.38)
            out[:, 1] += wave * (0.38 if k == 0 else 0.62)
    # The clay disc touches the brass for 0.35 ms: a rounded start instead of a digital edge.
    touch = round(0.00035 * SR)
    out[:touch] *= (np.sin(np.linspace(0, np.pi / 2, touch)) ** 2)[:, None]
    tick = bandpass(rng.standard_normal((round(0.012 * SR), 2)), 2200, 9000)
    tick *= np.exp(-np.arange(len(tick)) / (0.0011 * SR))[:, None]
    out[: len(tick)] += tick * 0.10
    return out * force


def render() -> Array:
    out = np.zeros((LENGTH, 2))
    for i, (cue, force, bright) in enumerate(STRIKES):
        start = CUES[cue] * SPF
        x = strike(force, bright, 100 + i, 9.0)[: LENGTH - start]
        out[start : start + len(x)] += x
    return out
