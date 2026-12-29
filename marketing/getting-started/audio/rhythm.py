"""Soft percussion and the texture bed, both made from recordings of skin, wood and seeds.

A hit peaks at -20 dBFS at velocity 0.5. Velocity changes its level and how open it sounds.
"""

from collections.abc import Callable, Sequence
from functools import cache

import numpy as np
from scipy.interpolate import PchipInterpolator
from scipy.signal import resample_poly

from common import BEATS, CHAPTERS, FRAMES, LENGTH, SPF, SR, Array, Note, Score, bandpass, db, highpass, lowpass
from fetch_samples import SAMPLES
from sampler import read_sample

STRUCK = "Idiophones/Struck Idiophones"
WOOD = "VSCO 1 Percussion/varWood"
SKIN = [f"Percussion/BDrumNewhit_v{v}_rr{r}_Sum.wav" for v in (1, 2) for r in (1, 2)]
RUBS = [f"{STRUCK}/Cabasa/Cabasa1_Rub_v{v}_rr{r}_Mid.wav" for v in (1, 2) for r in (1, 2)]
SHAKES = {
    way: [f"{STRUCK}/Shaker, Small/Mid_Shaker{kind}_{way}_rr{r}.wav" for kind in ("Double", "HighFaster", "LowFaster") for r in (1, 2)]
    for way in ("Down", "Up")
}
CLICKS = [f"{WOOD}/wood_click_pp_{k}.wav" for k in (1, 2, 3)]
BOX = [f"{STRUCK}/Cajon/Cajon_hit1_mp_rr{r}.wav" for r in (1, 2)]
DRUM = [f"Membranophones/Struck Membranophones/Frame Drum/HDrumS_HitMuted_v3_rr{r}_Sum.wav" for r in (1, 2)]
SEEDS = [f"{WOOD}/maraca_shake.wav", *(f"{STRUCK}/Shaker, Small/Mid_Shaker_Roll_Fast_rr{r}.wav" for r in (1, 2))]

PEAK = db(-20)
KICK_ENERGY = 700.0  # sum of squares of a kick that peaks at about 1


# --- recordings --------------------------------------------------------------------------------------


@cache
def recording(path: str) -> Array:
    """The whole take at 48 kHz without its rumble, peak-normalised."""
    rate, x = read_sample(SAMPLES / path)
    if rate != SR:
        common = np.gcd(rate, SR)
        x = resample_poly(x, SR // common, rate // common, axis=0)
    x = highpass(x, 30)
    return x / np.abs(x).max()


@cache
def struck(path: str) -> Array:
    """The take from its onset."""
    x = recording(path)
    return x[max(0, int(np.argmax(np.abs(x).max(axis=1) > 0.2)) - round(0.001 * SR)) :]


def speeded(x: Array, ratio: float, seconds: float) -> Array:
    """Pitch and length changed together, as with a larger or smaller object. At most `seconds` long."""
    n = min(int((len(x) - 1) / ratio), round(seconds * SR))
    t = np.arange(n) * ratio
    return np.stack([np.interp(t, np.arange(len(x)), x[:, c]) for c in range(2)], axis=1).astype(np.float32)


def edges(x: Array, rise: float, fall: float) -> Array:
    """Rounded start and end, in seconds."""
    a, b = min(round(rise * SR), len(x)), min(round(fall * SR), len(x))
    x[:a] *= (np.sin(np.linspace(0, np.pi / 2, a)) ** 2)[:, None].astype(np.float32)
    x[len(x) - b :] *= (np.cos(np.linspace(0, np.pi / 2, b)) ** 2)[:, None].astype(np.float32)
    return x


def dying(x: Array, tau: float) -> Array:
    return x * np.exp(-np.arange(len(x)) / (tau * SR))[:, None].astype(np.float32)


def cents(rng: np.random.Generator, spread: float) -> float:
    return 2 ** (float(np.clip(rng.normal(0, spread), -2 * spread, 2 * spread)) / 1200)


def around_swell(x: Array, before: float, after: float) -> tuple[Array, int]:
    """Cuts a stroke around its loudest moment and says where that is, because the ear takes it as the beat."""
    n = round(0.012 * SR)
    power = np.convolve((x**2).sum(axis=1), np.hanning(n), "same")
    top = int(np.argmax(power))
    start = max(0, top - round(before * SR))
    return edges(x[start : top + round(after * SR)].copy(), before * 0.8, after * 0.8), top - start


# --- hits --------------------------------------------------------------------------------------------
# Each returns the sound and the sample in it that belongs on the beat. `turn` counts the hits of the part.


class Takes:
    """Never gives the same take twice in a row."""

    def __init__(self, rng: np.random.Generator) -> None:
        self.rng = rng
        self.last: str | None = None

    def pick(self, takes: Sequence[str]) -> str:
        free = [t for t in takes if t != self.last]
        self.last = free[int(self.rng.integers(len(free)))]
        return self.last


def kick(takes: Takes, turn: int, v: float) -> tuple[Array, int]:
    """A felt beater on a slack skin, tuned from 75 Hz to A1, the fifth of the home key."""
    r = takes.rng
    seconds = 0.18 + 0.08 * min(1.0, v / 0.7)
    tune = cents(r, 12)
    skin = lowpass(speeded(struck(takes.pick(SKIN)), 55 / 75 * tune, seconds), 120 + 80 * v, 4)
    t = np.arange(len(skin)) / SR
    body = np.sin(2 * np.pi * 55 * tune * t) * np.exp(-t / 0.075)
    x = skin / np.abs(skin).max() * 0.75 + (body * 0.4).astype(np.float32)[:, None]
    x = edges(x, 0.008, seconds * 0.6)
    # Even by energy and not by peak: the skins ring differently, and a pulse in the bass has to be steady.
    return x * np.float32(np.sqrt(KICK_ENERGY / (x**2).sum(axis=0).mean())), round(0.005 * SR)


def brush(takes: Takes, turn: int, v: float) -> tuple[Array, int]:
    """Beads rubbed over metal, slowed until they sound like wires on a skin, with a little of the skin itself."""
    r = takes.rng
    x = speeded(recording(takes.pick(RUBS)), 0.56 * cents(r, 60), 0.6)
    x = highpass(lowpass(x, 4800 + 4600 * v, 2), 350)
    x, top = around_swell(x, 0.030 + 0.020 * r.random(), 0.050 + 0.075 * min(1.0, v) + 0.015 * r.random())
    x = lowpass(x / np.abs(x).max(), 9000, 8)  # air, but no hiss on top of it
    skin = dying(speeded(struck(SKIN[turn % 2]), 2.6 * cents(r, 40), 0.09), 0.025)
    skin = edges(lowpass(skin, 500), 0.006, 0.03) / np.abs(skin).max()
    n = min(len(skin), len(x) - top)
    x[top : top + n] += skin[:n] * 0.22
    return edges(x, 0.002, 0.01), top


def shaker(takes: Takes, turn: int, v: float) -> tuple[Array, int]:
    """Down and up strokes in turn. The up stroke is the lighter one."""
    r = takes.rng
    up = turn % 2 == 1
    x = speeded(recording(takes.pick(SHAKES["Up" if up else "Down"])), (0.74 if up else 0.70) * cents(r, 50), 0.3)
    x = highpass(lowpass(lowpass(x, min(8800, 5800 + 4400 * v), 3), 9000, 8), 900)
    x, top = around_swell(x, 0.035, 0.055 + 0.03 * r.random())
    return x * (0.8 if up else 1.0) / np.abs(x).max(), top


def rim(takes: Takes, turn: int, v: float) -> tuple[Array, int]:
    """A fingertip on a wooden box: a block slowed from 1367 Hz to D5 and damped, and the box under it.

    About one hit in three, never two in a row, lands on a small frame drum of the same pitch instead.
    """
    r = takes.rng
    if r.random() < 0.5 and takes.last not in DRUM:
        x = speeded(struck(takes.pick(DRUM)), 587 / 538 * cents(r, 15), 0.16)
        x = dying(highpass(lowpass(x, 1500 + 1500 * v), 130), 0.045)
        return edges(x / np.abs(x).max(), 0.003, 0.06), 0
    x = speeded(struck(takes.pick(CLICKS)), 587 / 1367 * cents(r, 10), 0.12)
    x = dying(lowpass(x, 1100 + 1500 * v), 0.022)
    box = dying(highpass(speeded(struck(BOX[turn % 2]), 0.9 * cents(r, 30), 0.12), 170), 0.03)
    n = min(len(x), len(box))
    x = x[:n] / np.abs(x).max() + lowpass(box[:n], 1200) / np.abs(box).max() * 0.35
    return edges(x, 0.002, 0.05), 0


# How to hit, mean lateness and its spread in seconds, spread of the pan position.
KIT: dict[str, tuple[Callable[[Takes, int, float], tuple[Array, int]], float, float, float]] = {
    "kick": (kick, 0.000, 0.003, 0.0),
    "brush": (brush, 0.007, 0.008, 0.10),
    "shaker": (shaker, 0.006, 0.008, 0.12),
    "rim": (rim, 0.002, 0.007, 0.05),
}


def _put(out: Array, x: Array, start: int, pan: float) -> None:
    """`pan` runs from -1 to 1 and is meant to stay small."""
    skip = max(0, -start)
    n = min(len(x), LENGTH - start)
    if n <= skip:
        return
    gains = np.array([np.cos((pan + 1) * np.pi / 4), np.sin((pan + 1) * np.pi / 4)]) * np.sqrt(2)
    out[start + skip : start + n] += x[skip:n] * gains.astype(np.float32)


def play(part: str, notes: Sequence[Note]) -> Array:
    """Dry stereo bus of one instrument."""
    hit, late, spread, wander = KIT[part]
    rng = np.random.default_rng([2026, list(KIT).index(part)])
    takes = Takes(rng)
    out = np.zeros((LENGTH, 2), np.float32)
    for turn, n in enumerate(sorted(notes, key=lambda n: n.frame)):
        x, beat = hit(takes, turn, n.v)
        level = PEAK * (n.v / 0.5) ** 2 * db(float(np.clip(rng.normal(0, 0.7), -1.4, 1.4)))
        shift = late + float(np.clip(rng.normal(0, spread), -2 * spread, 2 * spread))
        pan = float(np.clip(rng.normal(0, wander), -2 * wander, 2 * wander))
        _put(out, x * np.float32(level), round(n.frame * SPF + shift * SR) - beat, pan)
    return out


# --- texture bed -------------------------------------------------------------------------------------

AIR_RMS = db(-55)
RATE = 20  # control points per second
RAMP = 6.0  # seconds; between the ends of the film nothing in the bed moves faster than a slow breath
# Per chapter: level and treble of the bed in dB, and ticks per minute.
CLIMATE = {
    "intro": (0.0, -1.0, 4.0),
    "why": (-2.5, -2.0, 4.0),
    "trip": (-1.5, 0.0, 6.0),
    "activate": (-2.0, -1.0, 6.0),
    "pick": (-1.0, 0.0, 6.0),
    "claude": (1.5, 2.0, 8.0),
    "decide": (2.5, 3.0, 9.0),
    "build": (-1.5, 0.0, 5.0),
    "chatgpt": (-1.0, 0.0, 6.0),
    "cloudflare": (-0.5, 0.5, 6.0),
    "other": (-1.0, 0.0, 6.0),
    "bearer": (-1.0, 0.0, 6.0),
    "recover": (-1.5, -1.0, 5.0),
    "close": (0.0, -1.0, 3.0),
}
# Hertz, level: falling 3 dB per octave like the noise of a quiet place.
LAYERS = ((200, 520, 1.0), (520, 1500, 0.55), (1500, 4200, 0.26))


def _climate(t: Array, column: int) -> Array:
    """One column of CLIMATE over `t` seconds, bending slowly from the middle of a chapter to the next."""
    # A chapter that has no climate of its own lies between those of its neighbours.
    known = [c for c in CHAPTERS if c in CLIMATE]
    middle = [(CHAPTERS[c]["from"] + CHAPTERS[c]["to"]) / 2 * SPF / SR for c in known]
    return PchipInterpolator(middle, [CLIMATE[c][column] for c in known])(np.clip(t, middle[0], middle[-1]))


def _presence(t: Array) -> Array:
    """1 almost from the first to the last frame, and nearly 0 while the finished work is looked at."""
    end = FRAMES * SPF / SR
    a, b = BEATS["bld.refresh"]["from"] * SPF / SR, BEATS["bld.result"]["to"] * SPF / SR

    def smooth(x: Array) -> Array:
        x = np.clip(x, 0, 1)
        return x * x * (3 - 2 * x)

    hush = smooth((t - a + RAMP) / RAMP) * smooth((b + RAMP - t) / RAMP)
    # The mix fades the last seconds too, so the bed only has to end, not to retreat.
    return smooth((t + 0.3) / 1.5) * smooth((end - t) / 1.2) * (1 - 0.9 * hush)


def _wander(t: Array, rng: np.random.Generator, depth: float) -> Array:
    """Irregular slow movement in dB: turning points 7 to 15 seconds apart."""
    knots = [-10.0]
    while knots[-1] < t[-1] + 1:
        knots.append(knots[-1] + rng.uniform(7, 15))
    return PchipInterpolator(knots, rng.uniform(-depth, depth, len(knots)))(t)


def _ride(x: Array, t: Array, curve: Array) -> None:
    """Multiplies a full-length mono bus by a control curve, in place and in blocks."""
    block = 1 << 20
    for start in range(0, len(x), block):
        piece = x[start : start + block]
        piece *= np.interp(np.arange(start, start + len(piece)) / SR, t, curve).astype(np.float32)


def _seeds(rng: np.random.Generator) -> Array:
    """Seeds falling in slow motion: long grains of a shaker played at a third of its speed."""
    out = np.zeros((LENGTH, 2), np.float32)
    at = 0.0
    while at < LENGTH / SR:
        source = recording(SEEDS[int(rng.integers(len(SEEDS)))])
        speed = rng.uniform(0.17, 0.30)
        full = (len(source) - 1) / speed / SR
        seconds = min(rng.uniform(13, 18), full)
        offset = int(rng.uniform(0, full - seconds) * speed * SR)
        x = speeded(source[offset:], speed, seconds)
        x = highpass(lowpass(x, rng.uniform(1700, 2600), 3), 350)
        x *= (np.hanning(len(x)) / np.sqrt((x**2).mean()))[:, None].astype(np.float32)
        _put(out, x, round(at * SR), rng.uniform(-0.35, 0.35))
        at += seconds * rng.uniform(0.42, 0.7)
    return out


def _ticks(out: Array, rng: np.random.Generator) -> None:
    """Wood settling, now and then: single, distant, at no interval that repeats."""
    at, end = 7.0, LENGTH / SR - 10
    while at < end:
        now = np.array([at])
        wait = 60 / float(_climate(now, 2)[0])
        here = float(_presence(now)[0])
        if here > 0.6:
            source = CLICKS[int(rng.integers(3))] if rng.random() < 0.6 else BOX[int(rng.integers(2))]
            x = highpass(speeded(struck(source), rng.uniform(0.38, 0.8), 0.09), 250)
            x = edges(dying(lowpass(x, rng.uniform(1000, 2300)), rng.uniform(0.006, 0.016)), 0.002, 0.03)
            _put(out, x * np.float32(here * db(rng.uniform(-52, -45)) / np.abs(x).max()), round(at * SR), rng.uniform(-0.6, 0.6))
        at += 1.8 + rng.exponential(max(0.5, wait - 1.8))


def air(score: Score) -> Array:
    """The quiet of a place: soft filtered noise that never stands still, slow seeds and a few ticks.

    It follows the chapters of the film and not the notes, so `score` is only here for the shared interface.
    """
    rng = np.random.default_rng(4107)
    t = np.arange(0, LENGTH / SR + 1 / RATE, 1 / RATE)
    level, treble, presence = _climate(t, 0), _climate(t, 1), _presence(t)
    out = _seeds(rng) * np.float32(0.30)
    for k, (lo, hi, gain) in enumerate(LAYERS):
        together = _wander(t, rng, 3.0)
        for c in range(2):
            noise = bandpass(rng.standard_normal(LENGTH, np.float32), lo, hi)
            noise *= np.float32(gain / np.sqrt(np.mean(noise[: 10 * SR] ** 2)))
            _ride(noise, t, 10 ** ((together + _wander(t, rng, 1.5) + treble * k / 2) / 20))
            out[:, c] += noise
    for c in range(2):
        channel = out[:, c]
        _ride(channel, t, 10 ** (level / 20) * presence)
    # float64 accumulator: 40 million small squares lose digits in single precision.
    out *= np.float32(AIR_RMS / np.sqrt(np.mean([np.mean(out[:, c] ** 2, dtype=np.float64) for c in range(2)])))
    _ticks(out, rng)
    return out
