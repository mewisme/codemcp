"""Plays the recorded instruments: nearest sample, velocity layers, round robins, tuned and level-matched."""

import re
import wave
from dataclasses import dataclass
from fractions import Fraction
from functools import cache
from pathlib import Path

import numpy as np
from scipy.signal import resample_poly

from clock import LENGTH, SPF, SR
from dsp import Array, db, k_weight, lowpass
from fetch_samples import SAMPLES

PC = {"C": 0, "C#": 1, "D": 2, "D#": 3, "E": 4, "F": 5, "F#": 6, "G": 7, "G#": 8, "A": 9, "A#": 10, "B": 11}


@dataclass(frozen=True)
class Spec:
    """Where a recording lives and how its name encodes the pitch and the layer."""

    folder: str
    name: str
    middle: int  # MIDI number of the C the library calls octave 0
    layers: tuple[str, ...]  # soft to loud
    split: tuple[float, ...] = ()  # velocity at which the next layer takes over
    low: int = 0
    high: int = 127


SPECS = {
    "piano": Spec("Keys/Upright Piano", r"Player_dyn(?P<layer>\d)_rr1_(?P<index>\d+)", 0, ("1", "2"), (0.62,), 25, 97),
    "violin": Spec("Strings/Violin Section/susVib", r"susVib_(?P<note>[A-G]#?)(?P<oct>\d)_(?P<layer>v\d)", 24, ("v1", "v2")),
    "viola": Spec("Strings/Viola Section/susvib", r"susvib_(?P<note>[A-G]#?)(?P<oct>\d)_(?P<layer>v\d)", 24, ("v1", "v2")),
    "cello": Spec("Strings/Cello Section/susvib", r"susvib_(?P<note>[A-G]#?)(?P<oct>\d)_(?P<layer>v\d)", 24, ("v1", "v3")),
    "arco": Spec("Strings/Solo Contrabass/SusVib", r"SusVib_(?P<note>[A-G]#?)(?P<oct>\d)_(?P<layer>v\d)", 24, ("v1", "v3")),
    "solo": Spec("Strings/Solo Violin/Arco Vib", r"ArcoVib_(?P<note>[A-G]#?)(?P<oct>\d)_(?P<layer>[pf])", 12, ("p",)),
    "pizz_violin": Spec("Strings/Violin Section/Pizz", r"Pizz_(?P<note>[A-G]#?)(?P<oct>\d)_(?P<layer>v\d)", 24, ("v1", "v2"), (0.34,)),
    "pizz_viola": Spec("Strings/Viola Section/pizz", r"pizz_(?P<note>[A-G]#?)(?P<oct>\d)_(?P<layer>v\d)", 24, ("v1", "v2"), (0.34,)),
    "pizz_cello": Spec("Strings/Cello Section/pizzT", r"pizzT_(?P<note>[A-G]#?)(?P<oct>\d)_(?P<layer>v\d)", 24, ("v1", "v2"), (0.34,)),
    "bass": Spec("Strings/Solo Contrabass/Pizz", r"Pizz_(?P<note>[A-G]#?)(?P<oct>\d)_(?P<layer>v\d)", 24, ("v1",)),
    "harp": Spec("Strings/Harp", r"KSHarp_(?P<note>[A-G]#?)(?P<oct>\d)_(?P<layer>m?[pf])", 12, ("mf",), (), 38, 91),
    "glock": Spec("Percussion/Glock", r"glock_(?P<layer>medium)_(?P<note>[A-G]#?)(?P<oct>\d)", 24, ("medium",)),
    "marimba": Spec("Percussion/Marimba", r"Outrigger_(?P<note>[A-G]#?)(?P<oct>\d)_(?P<layer>loud)", 24, ("loud",)),
}
SUSTAINED = {"violin", "viola", "cello", "arco", "solo"}
REFERENCE_DB = -26.0
MAX_SPREAD = 12  # cents


def read_sample(path: Path) -> tuple[int, Array]:
    """PCM of any width as float stereo."""
    with wave.open(str(path), "rb") as f:
        rate, width, channels = f.getframerate(), f.getsampwidth(), f.getnchannels()
        raw = np.frombuffer(f.readframes(f.getnframes()), np.uint8).reshape(-1, width)
    wide = np.zeros((len(raw), 4), np.uint8)
    wide[:, 4 - width :] = raw
    x = wide.view("<i4")[:, 0].reshape(-1, channels) / 2**31
    return rate, np.repeat(x, 2, axis=1) if channels == 1 else x[:, :2]


def envelope(x: Array, rate: int, seconds: float) -> Array:
    n = max(1, round(seconds * rate))
    total = np.concatenate([[0.0], np.cumsum((x**2).mean(axis=1))])
    middle = np.arange(len(x))
    lo, hi = np.maximum(middle - n // 2, 0), np.minimum(middle - n // 2 + n, len(x))
    return np.sqrt(np.maximum(total[hi] - total[lo], 0) / n)


def partials(x: Array, rate: int, start: float, midi: int, seconds: float) -> tuple[Array, Array, float]:
    """(cents, amplitude) of the first five partials, and the strongest sound below them all."""
    a = round((start + 0.05) * rate)
    part = x[a : a + round(seconds * rate)].mean(axis=1)
    size = 1 << 19
    s = np.abs(np.fft.rfft(part * np.hanning(len(part)), size))
    cents, level = [], []
    for h in range(1, 6):
        ideal = 440 * 2 ** ((midi - 69) / 12) * h
        lo, hi = (round(ideal * 2 ** (c / 1200) * size / rate) for c in (-60, 60))
        if hi >= len(s):
            break
        k = lo + int(np.argmax(s[lo:hi]))
        cents.append(1200 * np.log2(k * rate / size / ideal))
        level.append(s[k])
    first = 440 * 2 ** ((midi - 69) / 12)
    below = s[round(35 * size / rate) : round(first * 0.9 * size / rate)].max(initial=0)
    return np.array(cents), np.array(level), float(below)


def cents_off(x: Array, rate: int, start: float, midi: int) -> tuple[int, float]:
    """A first tuning estimate from the first six harmonics, and how strong the pitch is."""
    a = round((start + 0.05) * rate)
    part = x[a : a + round(0.9 * rate)].mean(axis=1)
    size = 1 << 19
    s = np.abs(np.fft.rfft(part * np.hanning(len(part)), size))
    s /= s.max()
    harmonics = np.arange(1, 7)
    scores = []
    for c in range(-45, 46):
        f = 440 * 2 ** ((midi - 69 + c / 100) / 12) * harmonics
        f = f[f < rate * 0.45]
        scores.append((np.sqrt(s[np.round(f * size / rate).astype(int)]) / np.sqrt(harmonics[: len(f)])).sum())
    best = int(np.argmax(scores))
    return best - 45, float(scores[best] / np.median(scores))


@dataclass(frozen=True)
class Take:
    path: Path
    midi: int
    layer: str
    cents: int
    onset: float  # seconds into the file
    gain: float
    end: float


@cache
def takes(instrument: str) -> tuple[Take, ...]:
    spec = SPECS[instrument]
    out = []
    for path in sorted((SAMPLES / spec.folder).glob("*.wav")):
        m = re.search(spec.name, path.name)
        if not m or m["layer"] not in spec.layers:
            continue
        if "index" in m.groupdict():
            midi = 21 + 2 * int(m["index"])
        else:
            midi = 12 * int(m["oct"]) + PC[m["note"]] + spec.middle
        if not spec.low <= midi <= spec.high:
            continue
        rate, x = read_sample(path)
        sustained = instrument in SUSTAINED
        env = envelope(x, rate, 0.03 if sustained else 0.0015)
        if sustained:
            level = np.median(env[: round(4 * rate)])
            onset = int(np.argmax(env > 0.35 * level)) / rate
            body = np.nonzero(env > 0.45 * level)[0]
            end = body[-1] / rate
            window = x[round((onset + 0.4) * rate) : round((onset + 2.8) * rate)]
        else:
            onset = int(np.argmax(env > 0.3 * env[: round(1.2 * rate)].max())) / rate
            end = len(x) / rate
            window = x[round(onset * rate) : round((onset + 0.18) * rate)]
        cents, strength = cents_off(x, rate, onset + (0.3 if sustained else 0), midi)
        if abs(cents) >= 40 or strength < 1.02:
            continue  # the pitch could not be confirmed: leave this take out
        # The ear follows the loud partials, so they decide the tuning. Where they disagree with each other
        # (a wood or room resonance beside the string) no tuning is right, and a neighbour is used instead.
        window_s = 0.35 if instrument.startswith("pizz") else 0.7
        each, level, below = partials(x, rate, onset + (0.3 if sustained else 0), midi, window_s)
        cents = round(float((each * level).sum() / level.sum()))
        if np.abs(each - cents)[level > 0.35 * level.max()].max() > MAX_SPREAD or below > 0.5 * level.max():
            continue
        # K weighting alone would call a low string quiet and turn it up until it booms.
        gain = db(REFERENCE_DB) / np.sqrt(max((k_weight(window) ** 2).mean(), (window**2).mean() * 1.3))
        if gain > db(30):
            continue  # so quiet that the microphones would be heard with it
        out.append(Take(path, midi, m["layer"], cents, onset, gain, end))
    if not out:
        raise FileNotFoundError(f"no samples for {instrument}: run fetch_samples.py")
    return tuple(out)


@cache
def pitched(take: Take, midi: int) -> Array:
    """The take, retuned and brought to 48 kHz by band-limited resampling, starting 4 ms before its onset."""
    rate, x = read_sample(take.path)
    lead = 0.12 if take.end < len(x) / rate else 0.004
    x = x[max(0, round((take.onset - lead) * rate)) :]
    speed = 2 ** ((midi - take.midi - take.cents / 100) / 12) * rate / SR
    step = Fraction(1 / speed).limit_denominator(700)
    return resample_poly(x, step.numerator, step.denominator, axis=0) * take.gain


def lead_of(take: Take, midi: int, wanted: float) -> int:
    """Samples between the start of `pitched` and the onset."""
    have = min(wanted, take.onset)
    return round(have * SR / 2 ** ((midi - take.midi - take.cents / 100) / 12))


def pick(instrument: str, midi: int, layer: str, turn: int) -> Take:
    group = [t for t in takes(instrument) if t.layer == layer]
    near = min(abs(t.midi - midi) for t in group)
    if near > 3:  # the layer does not reach this note: the closest recording of any layer is better
        group = list(takes(instrument))
        near = min(abs(t.midi - midi) for t in group)
    if near > 5:
        raise ValueError(f"{instrument} has no sample near {midi}")
    group = [t for t in group if abs(t.midi - midi) == near]
    return group[turn % len(group)]


def velocity_gain(v: float) -> float:
    """0.5 is the reference; halving the velocity is 12 dB."""
    return (v / 0.5) ** 2


class Player:
    """One instrument, one bus."""

    def __init__(self, instrument: str, seed: int) -> None:
        self.instrument = instrument
        self.rng = np.random.default_rng(seed)
        self.out = np.zeros((LENGTH, 2))
        self.turns: dict[int, int] = {}

    def _add(self, x: Array, start: int) -> None:
        if start < 0:
            x, start = x[-start:], 0
        n = min(len(x), LENGTH - start)
        if n > 0:
            self.out[start : start + n] += x[:n]

    def _turn(self, midi: int) -> int:
        self.turns[midi] = self.turns.get(midi, -1) + 1
        return self.turns[midi]

    def _shift(self, exact: bool) -> int:
        return 0 if exact else round(float(np.clip(self.rng.normal(0, 0.0038), -0.008, 0.008)) * SR)

    def strike(self, midi: int, frame: float, frames: float, v: float, exact: bool, bright: float, damp: float) -> None:
        """A plucked or struck note. `bright` is the low-pass at v = 0.5, `damp` the release in seconds."""
        spec = SPECS[self.instrument]
        v = v if exact else v * float(self.rng.uniform(0.93, 1.07))
        layer = spec.layers[sum(v >= s for s in spec.split)]
        take = pick(self.instrument, midi, layer, self._turn(midi))
        x = pitched(take, midi)
        n = min(len(x), round(frames * SPF) + round(damp * 5 * SR))
        x = x[:n] * velocity_gain(v)
        hold = round(frames * SPF)
        if n > hold:
            x = x.copy()
            x[hold:] *= np.exp(-np.arange(n - hold) / (damp * SR))[:, None]
        fade = min(n, 400)
        x[-fade:] *= np.linspace(1, 0, fade)[:, None]
        x[:96] *= np.linspace(0, 1, 96)[:, None]
        cut = float(np.clip(bright * (v / 0.5) ** 0.9 * 2 ** ((midi - 60) / 30), 500, 16000))
        x = lowpass(x, cut, 1 if cut > 5000 else 2)
        self._add(x, round(frame * SPF) + self._shift(exact) - lead_of(take, midi, 0.004))

    def bow(
        self,
        midi: int,
        frame: float,
        frames: float,
        dynamics: list[tuple[float, float]],
        attack: float,
        release: float,
        exact: bool,
        bright: float,
    ) -> None:
        """A sustained note. `dynamics` are (frame after the start, velocity) points."""
        spec = SPECS[self.instrument]
        turn = self._turn(midi)
        total = round(frames * SPF) + round(release * SR)
        t = np.arange(total) / SPF
        level = np.interp(t, [p for p, _ in dynamics], [v for _, v in dynamics])
        # The loud layer is blended in with the dynamic, as a bow leans into the string.
        lean = np.clip((level - 0.3) / 0.45, 0, 1) if len(spec.layers) > 1 else np.zeros(total)
        mixed = np.zeros((total, 2))
        for layer, weight in ((spec.layers[0], np.cos(lean * np.pi / 2)), (spec.layers[-1], np.sin(lean * np.pi / 2))):
            if weight.max() < 1e-3:
                continue
            take = pick(self.instrument, midi, layer, turn)
            mixed += self._held(take, midi, total) * weight[:, None]
        mixed *= velocity_gain(level)[:, None]
        rise = min(total, round(attack * SR))
        mixed[:rise] *= (np.sin(np.linspace(0, np.pi / 2, rise)) ** 2)[:, None]
        fall = round(release * SR)
        mixed[total - fall :] *= (np.cos(np.linspace(0, np.pi / 2, fall)) ** 2)[:, None]
        cut = float(np.clip(bright * (max(v for _, v in dynamics) / 0.5) ** 0.6, 900, 14000))
        mixed = lowpass(mixed, cut, 1)
        self._add(mixed, round(frame * SPF) + self._shift(exact))

    def _held(self, take: Take, midi: int, total: int) -> Array:
        """The bowed body, continued by crossfading back into itself when the note outlasts the bow."""
        x = pitched(take, midi)
        ratio = SR / 2 ** ((midi - take.midi - take.cents / 100) / 12)
        first = lead_of(take, midi, 0.12)
        last = min(len(x), first + round((take.end - take.onset) * ratio) - round(0.15 * SR))
        body = x[first:last]
        if len(body) >= total:
            return self._even(body[:total])
        cross = round(0.8 * SR)
        loop = body[round(0.25 * len(body)) :]
        out = np.zeros((total + len(body), 2))
        out[: len(body)] = body
        filled = len(body)
        up = np.sin(np.linspace(0, np.pi / 2, cross))[:, None]
        while filled < total:
            out[filled - cross : filled] *= up[::-1]
            piece = loop.copy()
            piece[:cross] *= up
            end = filled - cross + len(piece)
            if end > len(out):
                out = np.vstack([out, np.zeros((len(piece), 2))])
            out[filled - cross : end] += piece
            filled = end
        return self._even(out[:total])

    def _even(self, x: Array) -> Array:
        """The solo violin holds one note for eight seconds: its bow changes are kept, its slow fading is not."""
        if self.instrument != "solo":
            return x
        slow = envelope(np.pad(x, ((SR // 2, SR // 2), (0, 0)), mode="reflect"), SR, 0.7)[SR // 2 : SR // 2 + len(x)]
        return x * (db(REFERENCE_DB) / np.maximum(slow, db(REFERENCE_DB - 20)))[:, None]
