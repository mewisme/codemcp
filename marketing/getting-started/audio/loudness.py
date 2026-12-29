"""How loud the written notes will be, without playing them: finds places that fall away or start with a blow.

Every note is an energy envelope. The gains and decays were fitted to a rendered performance; the sum follows it
within about 2 LU, which is enough to find a jump of 10.
"""

import math
from functools import lru_cache

import numpy as np

from common import FPS, FRAMES, Note, Score

STEP = 3  # film frames between two points of the curve
WINDOW = 8  # points of the 0.4 s momentary window
SECOND = FPS // STEP
END = 2 * SECOND  # the last chord fades
FLOOR = 2e-6  # air and room

# K-weighted power at velocity 0.5
POWER = {
    "piano": 3.5e-3, "vibes": 1.8e-3, "pulse": 1.8e-3, "pad": 7e-4, "lead": 1.3e-3, "sub": 5e-4, "cello": 9e-4,
    "harp": 1.8e-3, "pizz": 1.8e-3, "viola": 9e-4,
    "kick": 9.4e-4, "brush": 3.5e-4, "shaker": 2.4e-4, "rim": 3.4e-4,
}
# struck parts: seconds to 1/e of the energy at C4, semitones that halve it
DECAY = {"piano": (0.35, 18), "vibes": (0.5, 18), "harp": (0.35, 18), "pizz": (0.2, 40), "pulse": (0.2, 40)}
TAIL, TAIL_SHARE = 4, 0.3  # a string has a second, slower decay
DAMPED = {"piano": 0.2, "vibes": 0.2, "harp": 0.2, "pizz": 0.08, "pulse": 0.08}  # seconds
HIT = np.array([1.0, 0.5, 0.2])


@lru_cache(maxsize=2)
def curve(score: Score) -> np.ndarray:
    """Momentary loudness every STEP frames, in LU against an arbitrary zero."""
    total = np.zeros(FRAMES // STEP + 1)
    for n in score.notes:
        first = int(n.frame // STEP)
        x = HIT if not n.midi else _held(n, first) if n.dynamics else _struck(n, first)
        x = x[: len(total) - first]
        total[first : first + len(x)] += POWER[n.part] * (1 if n.dynamics else (n.v / 0.5) ** 4) * x
    return 10 * np.log10(np.convolve(total + FLOOR, np.ones(WINDOW) / WINDOW, "valid"))


def _struck(n: Note, first: int) -> np.ndarray:
    tau, octave = DECAY[n.part]
    tau *= 2 ** ((60 - n.midi) / octave)
    t = (np.arange(first, first + int(n.frames + 90) // STEP) + 0.5) * STEP - n.frame
    ringing = np.clip(t, 0, n.frames) / FPS
    x = (1 - TAIL_SHARE) * np.exp(-ringing / tau) + TAIL_SHARE * np.exp(-ringing / tau / TAIL)
    x *= np.exp(-np.clip(t - n.frames, 0, None) / FPS / DAMPED[n.part])
    x[t < 0] = 0
    return x


def _held(n: Note, first: int) -> np.ndarray:
    fall = 1.25 * n.release * FPS
    t = (np.arange(first, first + int(n.frames + fall) // STEP + 1) + 0.5) * STEP - n.frame
    at, v = zip(*n.dynamics)
    rise = np.sin(np.pi / 2 * np.clip(t / max(n.attack, 0.03) / FPS, 0, 1)) ** 4
    x = np.clip((t - n.frames) / fall, 0, 1)
    return rise * (np.exp(-3.5 * x) * np.cos(np.pi / 2 * x) ** 2) ** 2 * (np.interp(t, at, v) / 0.5) ** 4


def jumps(score: Score, limit: float) -> list[tuple[float, float]]:
    """(film frame, LU) of every change of more than `limit` within one second, the worst of each place."""
    level = curve(score)[: -END]
    size = np.zeros(len(level))
    for lag in range(2, SECOND + 1):
        change = level[lag:] - level[:-lag]
        size[lag // 2 : lag // 2 + len(change)] = np.where(
            np.abs(change) > np.abs(size[lag // 2 : lag // 2 + len(change)]), change, size[lag // 2 : lag // 2 + len(change)],
        )
    out = []
    left = np.abs(size)
    while left.max(initial=0) > limit:
        i = int(left.argmax())
        out.append(((i + WINDOW / 2) * STEP, float(size[i])))
        left[max(0, i - SECOND) : i + SECOND] = 0
    return sorted(out)


def peaks(score: Score, seconds: float, start: float, end: float) -> tuple[float, float, float]:
    """The loudest stretch with its middle between two film frames, the loudest one clear of them, and where that is."""
    power = 10 ** (curve(score) / 10)
    n = math.ceil(seconds * SECOND)
    level = 10 * np.log10(np.convolve(power, np.ones(n) / n, "valid"))
    middle = (np.arange(len(level)) + (n + WINDOW) / 2) * STEP
    half = seconds * FPS / 2
    inside = (middle >= start) & (middle <= end)
    clear = np.where((middle < start - half) | (middle > end + half), level, -np.inf)
    return float(level[inside].max()), float(clear.max()), float(middle[clear.argmax()])


def median(score: Score, start: float, end: float) -> float:
    """The median loudness between two film frames."""
    return float(np.median(curve(score)[int(start / STEP) : max(int(end / STEP), int(start / STEP) + 1)]))
