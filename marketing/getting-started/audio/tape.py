"""The colour of a synth bus: chorus, soft saturation, wow and flutter, rounded top. In blocks and in place."""

import numpy as np
from scipy.signal import butter, sosfilt

from common import SR, Array

BLOCK = 1 << 17
# Chorus of the pad, two voices: (delay in s, depth in s, Hz, start in turns).
CHORUS = ((0.0085, 0.0011, 0.31, 0.0), (0.0112, 0.0012, 0.43, 0.4))
CHORUS_LEVEL = 0.13
CHORUS_FROM = 500  # Hz. Below, a chorus is heard as an unsteady level
# The tape speed: (Hz, peak cents, start in turns). Every part runs on the same machine, 2.6 cents at the very most.
SPEED = ((0.37, 0.9, 0.0), (0.61, 0.7, 0.3), (0.93, 0.5, 0.7), (5.3, 0.3, 0.1), (7.9, 0.2, 0.5))
DRIVE = {"pad": 1.1, "pulse": 1.4, "lead": 1.2, "sub": 1.0}
BIAS = {"pad": 0.12, "pulse": 0.15, "lead": 0.12, "sub": 0.0}  # asymmetry, for the second harmonic
TOP = {"pad": (1, 9000), "pulse": (1, 7000), "lead": (3, 4500), "sub": (2, 900)}  # filter order, Hz


def _moved(x: Array, first: int, count: int, late: Array) -> Array:
    """Samples `first` onwards of a mono signal, each read `late` samples in the past. Cubic interpolation."""
    at = np.arange(first, first + count) - late
    whole = np.floor(at).astype(np.intp)
    f = (at - whole).astype(np.float32)
    a, b, c, d = (x.take(whole + k, mode="clip") for k in (-1, 0, 1, 2))
    return b + 0.5 * f * (c - a + f * (2 * a - 5 * b + 4 * c - d + f * (3 * (b - c) + d - a)))


def _chorus(x: Array) -> None:
    """Adds the moving voices to one channel and takes them from the other, so the sum of both ears stays steady."""
    middle = x.mean(axis=1)
    k = np.float32(1 / np.sqrt(1 + 2 * CHORUS_LEVEL**2))
    sos = butter(2, CHORUS_FROM, "high", fs=SR, output="sos")
    state = np.zeros((1, 2))
    for a in range(0, len(x), BLOCK):
        count = min(BLOCK, len(x) - a)
        t = np.arange(a, a + count) / SR
        first, second = (
            _moved(middle, a, count, (delay + depth * np.sin(2 * np.pi * (hz * t + turn))) * SR)
            for delay, depth, hz, turn in CHORUS
        )
        wet, state = sosfilt(sos, CHORUS_LEVEL * (first - second).astype(np.float64), zi=state)
        x[a : a + count, 0] += wet
        x[a : a + count, 1] -= wet
        x[a : a + count] *= k


def _wow(x: Array) -> None:
    for ch in range(2):
        dry = x[:, ch].copy()
        for a in range(0, len(x), BLOCK):
            count = min(BLOCK, len(x) - a)
            t = np.arange(a, a + count) / SR
            late = np.zeros(count)
            for hz, cents, turn in SPEED:
                late += cents * np.log(2) / 1200 / (2 * np.pi * hz) * SR * np.sin(2 * np.pi * (hz * t + turn))
            x[a : a + count, ch] = _moved(dry, a, count, late)


def colour(x: Array, part: str) -> Array:
    """Changes `x` and returns it."""
    if part == "pad":
        _chorus(x)
    if part != "sub":  # the sub stays exactly in tune
        _wow(x)
    drive, bias = DRIVE[part], BIAS[part]
    zero = np.tanh(bias)
    slope = drive * (1 - zero**2)
    order, hz = TOP[part]
    sos = np.concatenate([butter(1, 8, "high", fs=SR, output="sos"), butter(order, hz, "low", fs=SR, output="sos")])
    state = np.zeros((len(sos), 2, 2))
    for a in range(0, len(x), BLOCK):
        # The voices are dark and the drive is low, so the new partials stay far below the Nyquist frequency.
        y = (np.tanh(drive * x[a : a + BLOCK].astype(np.float64) + bias) - zero) / slope
        x[a : a + BLOCK], state = sosfilt(sos, y, axis=0, zi=state)
    return x
