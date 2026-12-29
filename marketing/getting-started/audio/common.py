"""The film clock, the shared note types, filters and meters. Every time is a film frame until the last moment.

Audio is float32, shape (LENGTH, 2), unless a name says mono.
"""

import json
import os
import re
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from scipy.signal import butter, resample_poly, sosfilt

AUDIO = Path(__file__).resolve().parent
ROOT = AUDIO.parent
BUILD = AUDIO / "build"
STEMS = BUILD / "stems"
MIX = ROOT / "public" / "audio" / "mix.wav"

# A build freezes both files and points these variables at the copies, because worker processes read them again.
TIMELINE_FILE = Path(os.environ.get("FILM_TIMELINE", ROOT / "src" / "timeline.json"))
SOUNDS_FILE = Path(os.environ.get("FILM_SOUNDS", BUILD / "sounds.json"))

TIMELINE = json.loads(TIMELINE_FILE.read_text("utf8"))
FPS: int = TIMELINE["fps"]
FRAMES: int = TIMELINE["frames"]
CHAPTERS: dict[str, dict] = {c["id"]: c for c in TIMELINE["chapters"]}
BEATS: dict[str, dict] = {b["id"]: b for b in TIMELINE["beats"]}  # story beats, not musical ones

SR = 48_000
SPF = SR // FPS
LENGTH = FRAMES * SPF

Array = np.ndarray

SOUNDS: list[dict] = json.loads(SOUNDS_FILE.read_text("utf8")) if SOUNDS_FILE.exists() else []


def cue(kind: str, beat: str, share: float, last: bool = False) -> int:
    """The film frame of the first (or last) event of a kind inside a story beat.

    Where the picture has not listed it, `share` of the way through the beat stands in for it.
    """
    b = BEATS[beat]
    found = [s["at"] for s in SOUNDS if s["kind"] == kind and b["from"] <= s["at"] < b["to"]]
    if found:
        return max(found) if last else min(found)
    return round(b["from"] + share * (b["to"] - b["from"]))


# part: stem. The mix also writes one stem with all of the music and one with the effects.
PARTS = {
    "piano": "piano",
    "pad": "synth", "pulse": "synth", "lead": "synth", "sub": "synth",
    "kick": "percussion", "brush": "percussion", "shaker": "percussion", "rim": "percussion",
    "vibes": "texture", "harp": "texture", "pizz": "texture", "viola": "texture", "cello": "texture", "air": "texture",
}
HELD = ("pad", "lead", "sub", "viola", "cello")  # bowed or sustained: they use `dynamics`, `attack` and `release`
MUSIC_STEMS = ("piano", "synth", "percussion", "texture")
# The sonic signature, over D major: 3 2 5 1. In the intro it stops before the last note, at the close it arrives.
BRAND = (78, 76, 69, 74)


# --- notes -------------------------------------------------------------------------------------------

NAMES = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
SHARP = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")


def pitch(name: str) -> int:
    """'C4' is 60."""
    m = re.fullmatch(r"([A-G])(#|b)?(\d)", name)
    if not m:
        raise ValueError(name)
    return 12 * (int(m[3]) + 1) + NAMES[m[1]] + {"#": 1, "b": -1, None: 0}[m[2]]


def name_of(midi: int) -> str:
    return f"{SHARP[midi % 12]}{midi // 12 - 1}"


@dataclass(frozen=True)
class Note:
    """`frames` is how long the note is held, before its release. `v` 0.5 is the reference, half of it is 12 dB less."""

    part: str
    midi: int
    frame: float
    frames: float
    v: float
    dynamics: tuple[tuple[float, float], ...] = ()  # held notes: (frame after the start, velocity)
    bright: float = 0.5  # 0 dark to 1 open: filter of a synth voice, felt of the piano
    attack: float = 0.25  # seconds, held notes only
    release: float = 0.6  # seconds, held notes only
    role: str = "bed"  # "bed", "bass", "theme", "answer" or "rhythm" (unpitched: midi is 0)


@dataclass(frozen=True)
class Chord:
    start: float
    end: float
    symbol: str
    tones: tuple[int, ...]  # pitch classes, root first
    key: str


@dataclass(frozen=True)
class Score:
    notes: tuple[Note, ...]
    chords: tuple[Chord, ...]  # contiguous from 0 to FRAMES

    def chord_at(self, frame: float) -> Chord:
        return next((c for c in self.chords if c.start <= frame < c.end), self.chords[-1])


# --- filters and meters ------------------------------------------------------------------------------


def db(x: float) -> float:
    return 10 ** (x / 20)


def to_db(x: float) -> float:
    return 20 * np.log10(max(float(x), 1e-12))


def _run(sos: Array, x: Array) -> Array:
    """Filters in double precision, because low cut-offs are unstable in single."""
    return sosfilt(sos.astype(np.float64), x.astype(np.float64, copy=False), axis=0).astype(np.float32)


def highpass(x: Array, hz: float, order: int = 2) -> Array:
    return _run(butter(order, hz, "high", fs=SR, output="sos"), x)


def lowpass(x: Array, hz: float, order: int = 2) -> Array:
    return _run(butter(order, hz, "low", fs=SR, output="sos"), x)


def bandpass(x: Array, lo: float, hi: float, order: int = 2) -> Array:
    return _run(butter(order, [lo, hi], "band", fs=SR, output="sos"), x)


def _biquad(b: list[float], a: list[float]) -> Array:
    return np.array([[*(v / a[0] for v in b), *(v / a[0] for v in a)]])


def shelf(x: Array, hz: float, gain_db: float, high: bool) -> Array:
    """RBJ shelf, slope 0.7: broad enough not to be heard as a filter."""
    amp = 10 ** (gain_db / 40)
    w = 2 * np.pi * hz / SR
    c, s = np.cos(w), np.sin(w)
    alpha = s / 2 * np.sqrt((amp + 1 / amp) * (1 / 0.7 - 1) + 2)
    k = 2 * np.sqrt(amp) * alpha
    q = 1 if high else -1
    b = [
        amp * ((amp + 1) + q * (amp - 1) * c + k),
        -2 * q * amp * ((amp - 1) + q * (amp + 1) * c),
        amp * ((amp + 1) + q * (amp - 1) * c - k),
    ]
    a = [
        (amp + 1) - q * (amp - 1) * c + k,
        2 * q * ((amp - 1) - q * (amp + 1) * c),
        (amp + 1) - q * (amp - 1) * c - k,
    ]
    return _run(_biquad(b, a), x)


def bell_eq(x: Array, hz: float, gain_db: float, q: float) -> Array:
    amp = 10 ** (gain_db / 40)
    w = 2 * np.pi * hz / SR
    alpha = np.sin(w) / (2 * q)
    b = [1 + alpha * amp, -2 * np.cos(w), 1 - alpha * amp]
    a = [1 + alpha / amp, -2 * np.cos(w), 1 - alpha / amp]
    return _run(_biquad(b, a), x)


# BS.1770 K weighting, published coefficients for 48 kHz.
_K = np.array(
    [
        [1.53512485958697, -2.69169618940638, 1.19839281085285, 1.0, -1.69065929318241, 0.73248077421585],
        [1.0, -2.0, 1.0, 1.0, -1.99004745483398, 0.99007225036621],
    ]
)


def k_weight(x: Array) -> Array:
    return _run(_K, x)


def _lufs(power: Array) -> Array:
    return -0.691 + 10 * np.log10(np.maximum(power, 1e-15))


def loudness_curve(x: Array, window: float = 0.4, hop: float = 0.1) -> tuple[Array, Array]:
    """(centre time in seconds, LUFS) over a sliding window. `x` is stereo."""
    p = np.concatenate([[0.0], np.cumsum((k_weight(x).astype(np.float64) ** 2).sum(axis=1))])
    n, h = round(window * SR), round(hop * SR)
    starts = np.arange(0, len(x) - n + 1, h)
    return (starts + n / 2) / SR, _lufs((p[starts + n] - p[starts]) / n)


def integrated(x: Array) -> float:
    """Integrated loudness with both gates of BS.1770-4. `x` is stereo and at least 0.4 s long."""
    _, blocks = loudness_curve(x)
    power = 10 ** ((blocks + 0.691) / 10)
    keep = blocks > -70
    if not keep.any():
        return float("-inf")
    relative = _lufs(power[keep].mean()) - 10
    return float(_lufs(power[keep & (blocks > relative)].mean()))


def true_peak(x: Array) -> float:
    return max(to_db(np.abs(resample_poly(x[:, c], 4, 1)).max()) for c in range(x.shape[1]))
