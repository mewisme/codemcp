"""The hand on the fader of the effects: each one is set so that it is just clear of the music around it.

"Margin" is the level of an effect over the music in the third octave in which it is heard best.
"""

import numpy as np
from common import FPS, LENGTH, SPF, SR, Array, db, to_db

# kind: (margin aimed at, most the level goes down, most it goes up), all in dB. The last also caps the peak:
# no event is louder than its LEVEL plus this.
RANGE = {
    "click": (8, 3, 6), "key": (8, 2, 9), "toggle": (6, 3, 5), "tick": (8, 1, 8), "open": (3, 2, 8), "send": (4, 3, 6),
    "request": (6, 2, 6), "allow": (7, 2, 6), "deny": (8, 2, 4), "connect": (5, 2, 7), "auth": (6, 2, 5),
    "success": (6, 2, 6), "error": (4, 2, 7), "move": (0, 2, 4), "turn": (2, 2, 7), "brand": (10, 1, 8),
    "edit": (6, 2, 7), "refresh": (7, 2, 6), "join": (8, 1, 5),
    "hint": (8, 1, 5),  # the unfinished brand, which stays softer than the whole one
}
FULL_BAND = {"brand": 6.0}  # most over the music as a whole, in dB
FULL_BAND_MAX = 3.0
# Contacts of 10 to 20 ms are judged in their loudest 20 ms, everything else in its first 120 ms.
SHORT = ("key", "tick")
STEP = 4.0  # dB per second between neighbours of one kind
FALL, FALL_MIN, DEPTH = 0.15, 0.08, 15.0  # seconds, seconds and dB by which a ringing figure lets go before the next event
SPAN = 0.7  # seconds, over which the keys of a typed span share their gain

RAMP, BODY = SR // 100, round(0.12 * SR)
_EDGE = np.sin(np.linspace(0, np.pi / 2, RAMP)) ** 2
LONG_WINDOW = np.concatenate([_EDGE, np.ones(BODY), _EDGE[::-1]]).astype(np.float32)[:, None]
SHORT_WINDOW = np.hanning(SR // 50).astype(np.float32)[:, None]
_CENTRES = 1000 * 2 ** (np.arange(-10, 10) / 3)  # 100 Hz to 8 kHz: nobody hears an effect by its top octave


def _cut(x: Array, start: int, n: int) -> Array:
    """`n` samples from `start`, silent outside of `x`."""
    out = np.zeros((n, 2), np.float32)
    a, b = max(start, 0), min(start + n, len(x))
    if b > a:
        out[a - start : b - start] = x[a:b]
    return out


def _bands(x: Array, window: Array) -> tuple[Array, float]:
    """Power in third octaves, and in all of them together with what lies outside."""
    size = 1 << 15 if len(window) > 4096 else 1 << 13
    power = (np.abs(np.fft.rfft(x * window, size, axis=0)) ** 2).sum(axis=1)
    total = np.concatenate([[0.0], np.cumsum(power)])
    lowest = 100 if len(window) > 4096 else 300  # 20 ms cannot tell bands apart below
    centres = _CENTRES[_CENTRES > lowest * 0.95]
    index = np.round(centres[:, None] * 2 ** np.array([-1 / 6, 1 / 6]) * size / SR).astype(int)
    return total[index[:, 1]] - total[index[:, 0]] + 1e-12, float(power[round(20 * size / SR) :].sum()) + 1e-12


class Fader:
    def __init__(self, music: Array) -> None:
        self.music = music

    def gain(self, kind: str, x: Array, frame: float, peak_db: float, onsets: tuple[float, ...] = (0.0,)) -> float:
        """dB to add to an effect `x` of peak 1 that is meant for `peak_db`. Of several notes the least clear one counts."""
        target, down, up = RANGE[kind]
        start = round(frame * SPF)
        if kind in SHORT:
            window = SHORT_WINDOW
            # The window may begin before the effect, so that its middle can lie on a sharp onset.
            heard = np.convolve((x[: SR // 5] ** 2).sum(axis=1), window[:, 0] ** 2)
            offsets = [int(np.argmax(heard)) - len(window) + 1]
        else:
            window = LONG_WINDOW
            offsets = [round(s * SR) - RAMP for s in onsets]
        margins, wholes = [], []
        for offset in offsets:
            mine, all_mine = _bands(_cut(x, offset, len(window)), window)
            theirs, all_theirs = _bands(_cut(self.music, start + offset, len(window)), window)
            # A band far under the strongest one of the effect does not carry it.
            carries = mine >= mine.max() * 0.01
            margins.append(10 * np.log10((mine / theirs)[carries].max()) + peak_db)
            wholes.append(10 * np.log10(all_mine / all_theirs) + peak_db)
        wanted = min(target - min(margins), FULL_BAND.get(kind, FULL_BAND_MAX) - max(wholes))
        return float(np.clip(wanted, -down, up))

    def masking(self, frame: float, midi: int) -> float:
        """Level in dB of the music within two semitones of a pitch while a note there would begin."""
        x = _cut(self.music, round(frame * SPF) - RAMP, len(LONG_WINDOW)) * LONG_WINDOW
        size = 1 << 15
        low, high = (round(440 * 2 ** ((midi + d - 69) / 12) * size / SR) for d in (-2, 2))
        return to_db(np.sqrt((np.abs(np.fft.rfft(x, size, axis=0)[low : high + 1]) ** 2).sum()))


def let_go(x: Array, seconds: float, spoken: float) -> None:
    """Damps what still rings of a figure, so that it is out of the way `seconds` after its start, but not before `spoken`."""
    n = round(min(FALL, seconds - spoken) * SR)
    a = max(0, round(seconds * SR) - n)
    if a >= len(x):
        return
    # The level moves on a half cosine in dB: a hand laid on the string, not a gate.
    curve = DEPTH * (0.5 - 0.5 * np.cos(np.linspace(0, np.pi, n)))
    ramp = (10 ** (-curve / 20)).astype(np.float32)[: len(x) - a, None]
    x[a : a + len(ramp)] *= ramp
    x[a + len(ramp) :] *= np.float32(db(-DEPTH))


def joined(kind: str, frames: list[float], gains: list[float]) -> list[float]:
    """The gains of all events of one kind as one hand would ride them.

    Keys move together along one slow curve. Of other neighbours the quieter one is brought up, so that no
    event stands out from the one before it.
    """
    t, g = np.array(frames) / FPS, np.array(gains)
    apart = np.abs(t[:, None] - t[None, :])
    if kind == "key":
        weight = np.exp(-0.5 * (apart / SPAN) ** 2)
        return ((weight * g).sum(axis=1) / weight.sum(axis=1)).tolist()
    return (g[None, :] - STEP * apart).max(axis=1).tolist()


def add(bus: Array, x: Array, frame: float, peak_db: float) -> None:
    """Puts an effect of peak 1 on the bus. The end of the film fades what is still ringing."""
    start = max(0, round(frame * SPF))
    x = x[: LENGTH - start] * np.float32(db(peak_db))
    if start + len(x) == LENGTH:
        n = min(len(x), SR // 4)
        x[-n:] *= np.linspace(1, 0, n, dtype=np.float32)[:, None]
    bus[start : start + len(x)] += x
