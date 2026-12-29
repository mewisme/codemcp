"""One room for everybody.

The nearest walls are image sources computed for each player's own seat, so side and distance come from
reflections and not only from a pan pot. Two diffuse tails are shared by all: a small warm room and a long,
soft, dark hall whose pitch drifts by a cent or two, which keeps held chords from standing still in it.
"""

from dataclasses import dataclass
from functools import cache

import numpy as np
from scipy.signal import butter, oaconvolve, sosfilt, sosfiltfilt

from common import SR, Array, bandpass

ROOM = np.array([9.4, 7.6, 4.1])
MICS = np.array([4.7, 1.5, 1.75])
SPACING = 0.19
AIM = np.radians(52)
SPEED = 343.0


@dataclass(frozen=True)
class Place:
    """Send levels are linear: at 1, a held tone in the middle register comes back from a tail as loud as it went in."""

    seat: tuple[float, float, float]  # metres; the audience is at y = 0, x grows to the right, 4.7 is the middle
    width: float  # of the dry sound: 0 is mono
    near: float = 0.0  # early reflections
    room: float = 0.0
    hall: float = 0.0
    echo: float = 0.0


PLACES = {
    "piano": Place((4.6, 3.0, 1.1), 0.75, 0.45, 0.22, 0.32),
    "pad": Place((4.7, 4.6, 1.4), 1.0, 0.25, 0.24, 0.52),
    "pulse": Place((4.95, 3.8, 1.3), 0.8, 0.35, 0.20, 0.22, 0.24),
    "lead": Place((4.5, 3.0, 1.5), 0.7, 0.35, 0.20, 0.42, 0.12),
    "sub": Place((4.7, 3.0, 1.0), 0.0),
    "kick": Place((4.7, 3.8, 0.6), 0.0, 0.2, 0.05),
    "brush": Place((5.0, 3.9, 1.0), 0.6, 0.45, 0.32, 0.10),
    "shaker": Place((5.2, 4.2, 1.3), 0.6, 0.45, 0.34, 0.12),
    "rim": Place((4.4, 4.2, 1.1), 0.25, 0.50, 0.36, 0.22),
    "vibes": Place((4.25, 4.4, 1.2), 0.7, 0.40, 0.26, 0.42, 0.10),
    "harp": Place((3.8, 3.5, 1.1), 0.7, 0.42, 0.24, 0.26),
    "pizz": Place((5.1, 3.8, 1.0), 0.5, 0.45, 0.28, 0.16),
    "viola": Place((5.9, 4.1, 1.1), 0.7, 0.42, 0.28, 0.42),
    "cello": Place((5.15, 3.6, 0.9), 0.6, 0.45, 0.28, 0.40),
    "air": Place((4.7, 5.0, 1.8), 1.0, 0.0, 0.26),
}


def _capture(source: Array) -> list[tuple[float, float]]:
    """(distance, gain) at each of the two angled cardioids."""
    out = []
    for side in (-1, 1):
        ray = source - MICS - np.array([side * SPACING / 2, 0, 0])
        angle = np.arctan2(ray[0], ray[1]) - side * AIM
        out.append((float(np.linalg.norm(ray)), 0.5 + 0.5 * np.cos(angle)))
    return out


def direct_gains(seat: tuple[float, float, float]) -> tuple[float, float]:
    """Constant power, 1 and 1 in the middle. Distance is judged by the mixer instead."""
    (_, left), (_, right) = _capture(np.array(seat))
    norm = np.hypot(left, right) / np.sqrt(2)
    return left / norm, right / norm


@cache
def early(seat: tuple[float, float, float]) -> Array:
    """Reflections up to the fourth order inside 95 ms, relative to the direct arrival."""
    n = round(0.095 * SR)
    orders = np.zeros((5, n + 32, 2))
    source = np.array(seat)
    straight = min(r for r, _ in _capture(source))
    taps = np.arange(-15, 17)
    for index in np.ndindex(5, 5, 5):
        cell = np.array(index) - 2
        for corner in np.ndindex(2, 2, 2):
            flip = np.array(corner)
            order = int(np.abs(2 * cell - flip).sum())
            if not 1 <= order <= 4:
                continue
            for ch, (r, gain) in enumerate(_capture(2 * cell * ROOM + (1 - 2 * flip) * source)):
                delay = (r - straight) / SPEED * SR
                whole = int(delay)
                if whole >= n - 1:
                    continue
                kernel = np.sinc(taps - (delay - whole)) * np.hanning(34)[1:-1]
                where = whole + taps
                ok = where >= 0
                orders[order][where[ok], ch] += kernel[ok] * gain * straight / r * 0.82**order
    # Plaster, wood and people: every bounce loses treble.
    out = sum(sosfilt(butter(1, 9000 / k**0.9, "low", fs=SR, output="sos"), orders[k], axis=0) for k in range(1, 5))
    return out[:n].astype(np.float32)


BANDS = (125, 250, 500, 1000, 2000, 4000, 8000)
TAILS = {  # seed, onset, rise, seconds to -60 dB per band
    "room": (11, 0.010, 0.030, (0.80, 0.90, 0.90, 0.80, 0.70, 0.50, 0.30)),
    "hall": (12, 0.028, 0.090, (3.0, 3.5, 3.5, 3.0, 2.3, 1.4, 0.7)),
}


@cache
def diffuse(kind: str) -> Array:
    """Dense tail: noise, shaped band by band by its own decay time."""
    seed, onset, rise, t60 = TAILS[kind]
    n = round((max(t60) * 1.15 + onset) * SR)
    white = np.random.default_rng(seed).standard_normal((n, 2))
    # Two microphones 19 cm apart agree below a few hundred hertz.
    low = sosfiltfilt(butter(1, 260, "low", fs=SR, output="sos"), white, axis=0)
    white += low.mean(axis=1, keepdims=True) * np.sqrt(2) * 0.9 - low
    t = np.arange(n) / SR
    out = np.zeros((n, 2))
    for hz, rt in zip(BANDS, t60):
        edges = [hz / np.sqrt(2), min(hz * np.sqrt(2), SR * 0.45)]
        band = sosfiltfilt(butter(2, edges, "band", fs=SR, output="sos"), white, axis=0)
        out += band * np.exp(-6.91 * t / rt)[:, None]
    out *= (np.sin(np.clip((t - onset) / rise, 0, 1) * np.pi / 2) ** 2)[:, None]
    # The noise has died to about -69 dB here; the last tenth takes it to nothing without a step.
    out *= np.clip((n - np.arange(n)) / (0.1 * n), 0, 1)[:, None]
    # Unit gain between 300 and 2400 Hz. Unit energy would count the treble, which is gone before the chords are.
    size = 1 << 18
    power = np.abs(np.fft.rfft(out, size, axis=0)) ** 2
    lo, hi = (round(hz * size / SR) for hz in (300, 2400))
    return (out / np.sqrt(power[lo:hi].mean(axis=0))).astype(np.float32)


ECHO_SECONDS = (0.41, 0.55)  # left, right
FEEDBACK = 0.28
REPEATS = 4  # the fifth would be 45 dB under the first


@cache
def echo() -> Array:
    """The two sides repeat at their own pace, so the repeats alternate. Each one is darker than the last."""
    ring = 2400
    out = np.zeros((round(max(ECHO_SECONDS) * REPEATS * SR) + ring, 2), np.float32)
    for ch, seconds in enumerate(ECHO_SECONDS):
        tap = np.zeros(ring)
        tap[0] = 1
        dark = butter(1, 2600, "low", fs=SR, output="sos")
        for k in range(REPEATS):
            tap = sosfilt(dark, tap)
            start = round(seconds * (k + 1) * SR)
            out[start : start + ring, ch] += tap * FEEDBACK**k
    return out


def _convolve(send: Array, impulse: Array) -> Array:
    """Overlap-add in pieces, because the transforms of a whole bus would take several times its memory."""
    n, block = len(send), 1 << 21
    out = np.zeros(n + len(impulse), np.float32)
    for start in range(0, n, block):
        piece = oaconvolve(send[start : start + block], impulse)
        out[start : start + len(piece)] += piece
    return out[:n]


def _drift(x: Array, ch: int) -> Array:
    """A delay wandering between 0 and 3 ms, over about ten seconds and differently on each side."""
    out = np.empty_like(x)
    padded = np.concatenate([np.zeros(160, x.dtype), x])
    block = 1 << 18
    for start in range(0, len(x), block):
        i = np.arange(start, min(start + block, len(x)))
        t = i / SR * 2 * np.pi
        delay = 0.0015 * SR * (1 + 0.6 * np.sin(0.093 * t + ch * 1.9) + 0.4 * np.sin(0.147 * t + 1 + ch * 2.6))
        whole = delay.astype(np.int64)
        part = (delay - whole).astype(np.float32)
        at = i - whole + 160
        out[start : start + len(i)] = padded[at] * (1 - part) + padded[at - 1] * part
    return out


def place(dry: Array, part: str) -> Array:
    """Seats a dry stereo bus of any length. The tails are cut off at its end."""
    p = PLACES[part]
    mid = (dry[:, 0] + dry[:, 1]) * np.float32(0.5)
    out = np.empty_like(dry, dtype=np.float32)
    side = (dry[:, 0] - dry[:, 1]) * np.float32(p.width / 2)
    left, right = direct_gains(p.seat)
    out[:, 0] = (mid + side) * np.float32(left)
    out[:, 1] = (mid - side) * np.float32(right)
    del side

    close = [(level, make()) for level, make in (
        (p.near, lambda: early(p.seat)), (p.room, lambda: diffuse("room")), (p.echo, echo)) if level]
    if not close and not p.hall:
        return out
    send = bandpass(mid, 180, 7000)
    del mid
    if close:
        impulse = np.zeros((max(len(x) for _, x in close), 2), np.float32)
        for level, x in close:
            impulse[: len(x)] += x * np.float32(level)
        for ch in range(2):
            out[:, ch] += _convolve(send, impulse[:, ch])
    if p.hall:
        tail = diffuse("hall") * np.float32(p.hall)
        for ch in range(2):
            out[:, ch] += _drift(_convolve(send, tail[:, ch]), ch)
    return out
