"""One room for everybody.

The nearest walls are image sources computed for each player's own seat, so a player's distance and
side come from reflections and not only from a pan pot. The diffuse end is shared by all, which is
what makes separate recordings sound as if they were made together. Strings also reach a slightly
longer hall.
"""

from functools import cache

import numpy as np
from scipy.signal import butter, fftconvolve, sosfilt, sosfiltfilt

from clock import LENGTH, SR

ROOM = np.array([9.4, 7.6, 4.1])
MICS = np.array([4.7, 1.5, 1.75])
SPACING = 0.19
AIM = np.radians(52)
SPEED = 343.0

# Seat (x, y, z) in metres: the audience is at y = 0, x grows to the right.
SEATS = {
    "piano": (3.3, 3.3, 1.1),
    "violin": (2.7, 3.0, 1.3),
    "solo": (3.6, 2.7, 1.5),
    "viola": (5.6, 3.6, 1.2),
    "cello": (6.4, 3.1, 0.9),
    "bass": (5.9, 4.4, 1.0),
    "harp": (2.2, 4.3, 1.2),
    "glock": (3.9, 5.2, 1.2),
    "marimba": (6.9, 4.8, 1.0),
    "wood": (5.2, 5.3, 1.1),
    "bell": (4.85, 2.4, 1.0),
    "table": (4.6, 2.3, 0.9),
    "left": (3.7, 2.4, 0.9),
    "right": (5.7, 2.4, 0.9),
    "far": (5.6, 6.4, 0.9),
}


def _capture(source: np.ndarray) -> list[tuple[float, float]]:
    """(distance, gain) at each of the two angled cardioids."""
    out = []
    for side in (-1, 1):
        mic = MICS + np.array([side * SPACING / 2, 0, 0])
        ray = source - mic
        r = float(np.linalg.norm(ray))
        angle = np.arctan2(ray[0], ray[1]) - side * AIM
        out.append((r, 0.5 + 0.5 * np.cos(angle)))
    return out


def direct_gains(seat: str) -> tuple[float, float]:
    """Constant-power gains of the direct sound; distance is judged by the mixer instead."""
    (_, left), (_, right) = _capture(np.array(SEATS[seat]))
    norm = np.hypot(left, right)
    return left / norm, right / norm


@cache
def early(seat: str) -> np.ndarray:
    """Reflections up to the fourth order inside 90 ms, relative to the direct arrival."""
    n = round(0.095 * SR)
    orders = [np.zeros((n + 32, 2)) for _ in range(5)]
    source = np.array(SEATS[seat])
    straight = min(r for r, _ in _capture(source))
    reach = range(-2, 3)
    taps = np.arange(-15, 17)
    for ix in reach:
        for iy in reach:
            for iz in reach:
                for flip in np.ndindex(2, 2, 2):
                    index = np.array([ix, iy, iz])
                    sign = 1 - 2 * np.array(flip)
                    image = 2 * index * ROOM + sign * source
                    order = int(np.abs(2 * index - np.array(flip)).sum())
                    if not 1 <= order <= 4:
                        continue
                    for ch, (r, gain) in enumerate(_capture(image)):
                        delay = (r - straight) / SPEED * SR
                        whole = int(delay)
                        if whole >= n - 1:
                            continue
                        kernel = np.sinc(taps - (delay - whole)) * np.hanning(34)[1:-1]
                        where = whole + taps
                        ok = where >= 0
                        orders[order][where[ok], ch] += kernel[ok] * gain * straight / r * 0.82**order
    out = np.zeros((n + 32, 2))
    for order in range(1, 5):
        # Plaster, wood and people: every bounce loses treble.
        sos = butter(1, 9000 / order**0.9, "low", fs=SR, output="sos")
        out += sosfilt(sos, orders[order], axis=0)
    return out[:n]


BANDS = (125, 250, 500, 1000, 2000, 4000, 8000)


@cache
def diffuse(kind: str) -> np.ndarray:
    """Dense tail: noise, shaped band by band by its own decay time."""
    seed, onset, rise, t60 = {
        "room": (11, 0.012, 0.035, (1.05, 1.05, 1.0, 0.95, 0.85, 0.65, 0.42)),
        "hall": (12, 0.030, 0.060, (2.1, 2.3, 2.3, 2.1, 1.7, 1.15, 0.65)),
    }[kind]
    n = round((max(t60) * 1.15 + onset) * SR)
    rng = np.random.default_rng(seed)
    white = rng.standard_normal((n, 2))
    # Two microphones 19 cm apart agree below a few hundred hertz.
    low = sosfiltfilt(butter(1, 260, "low", fs=SR, output="sos"), white, axis=0)
    white = white - low + low.mean(axis=1, keepdims=True) * np.sqrt(2) * 0.9
    t = np.arange(n) / SR
    out = np.zeros((n, 2))
    for hz, rt in zip(BANDS, t60):
        lo, hi = hz / np.sqrt(2), min(hz * np.sqrt(2), SR * 0.45)
        band = sosfiltfilt(butter(2, [lo, hi], "band", fs=SR, output="sos"), white, axis=0)
        out += band * np.exp(-6.91 * t / rt)[:, None]
    build = np.clip((t - onset) / rise, 0, 1)
    out *= (np.sin(build * np.pi / 2) ** 2)[:, None]
    return out / np.sqrt((out**2).sum(axis=0).mean())


def place(dry: np.ndarray, seat: str, width: float, near: float, room: float, hall: float) -> np.ndarray:
    """Seat a dry bus. `near`, `room` and `hall` are linear send levels."""
    left, right = direct_gains(seat)
    mid = dry.mean(axis=1)
    side = (dry[:, 0] - dry[:, 1]) / 2 * width
    out = np.stack([(mid + side) * left, (mid - side) * right], axis=1) * np.sqrt(2)
    impulse = np.zeros((max(len(early(seat)), len(diffuse("room")), len(diffuse("hall")) if hall else 0), 2))
    e = early(seat)
    impulse[: len(e)] += e * near
    for kind, send in (("room", room), ("hall", hall)):
        if send:
            tail = diffuse(kind)
            impulse[: len(tail)] += tail * send
    send = sosfilt(butter(2, 140, "high", fs=SR, output="sos"), mid)
    for ch in range(2):
        out[:, ch] += fftconvolve(send, impulse[:, ch])[:LENGTH]
    return out
