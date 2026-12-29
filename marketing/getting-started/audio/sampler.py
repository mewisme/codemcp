"""Plays the recorded instruments: a felted upright piano, a soft vibraphone, a harp, and violas and cellos.

Every recording is checked for its pitch, retuned, balanced between the channels and brought to one loudness.
"""

import hashlib
import json
import os
import re
from collections import Counter
from dataclasses import asdict, dataclass
from fractions import Fraction
from functools import cache, lru_cache
from pathlib import Path

import numpy as np
import soundfile
from scipy.ndimage import uniform_filter1d
from scipy.signal import butter, fftconvolve, resample_poly, sosfiltfilt

from common import BUILD, HELD, LENGTH, SHARP, SPF, SR, Array, Note, bandpass, db, highpass, k_weight, lowpass, shelf
from fetch_samples import MANIFEST, SAMPLES

REFERENCE_DB = -26.0  # K-weighted, at v = 0.5
SEED = 7_1103
SOURCE = Path(__file__).read_bytes()  # read now: the file may change while this version of it is running


@dataclass(frozen=True)
class Spec:
    """Where the recordings live and how a name encodes pitch and layer."""

    folder: str
    name: str
    lowest_c: int  # MIDI number of the C that the library calls octave 0, measured from the recordings
    layers: tuple[str, ...]  # soft to loud
    keys: tuple[int, int]
    cut: tuple[float, float]  # low-pass at v = 0.5 for `bright` 0.5 and 1
    split: float = 1.0  # velocity from which the louder layer is played
    damp: float = 0.18  # decay constant after the note is let go, seconds
    partials: int = 6  # how many harmonics are looked at for the tuning
    window: float = 1.0  # for how long, in seconds
    rise: tuple[float, float] = (0.006, 0.003)  # fade-in of a soft and of a loud struck note, seconds


# Most of the libraries write octaves one lower than MIDI does (A3 sounds at 440 Hz). The harp does not.
SPECS = {
    # The louder layer only: the soft one has nothing above 4 kHz but hiss, and felt comes from the filter.
    # One layer keeps neighbouring notes alike.
    "piano": Spec(
        "Chordophones/Zithers/Upright Piano, Knight/Sustains",
        r"Player_(?P<layer>vl2)_rr1_(?P<note>[A-G]#?)(?P<octave>\d)",
        24, ("vl2",), (27, 95), (4200, 9000),
    ),
    # The bars below C3 are left out: next to the ping of their fourth partial the fundamental is lost.
    "vibes": Spec(
        "Idiophones/Struck Idiophones/Vibraphone/Soft Mallets",
        r"Vibes_soft_(?P<note>[A-G]#?)(?P<octave>\d)_(?P<layer>v\d)",
        24, ("v1", "v2"), (60, 88), (4800, 10_000), split=0.55, damp=0.45, partials=1,
    ),
    # Not an instrument of the score: only the first moment of these notes is used, under the soft ones.
    "mallet": Spec(
        "Idiophones/Struck Idiophones/Vibraphone/Hard Mallets",
        r"Vibes_hard_(?P<note>[A-G]#?)(?P<octave>\d)_(?P<layer>v2)",
        24, ("v2",), (60, 88), (4800, 10_000), partials=1,
    ),
    "cello": Spec(
        "Strings/Cello Section/susvib",
        r"susvib_(?P<note>[A-G]#?)(?P<octave>\d)_(?P<layer>v\d)",
        24, ("v1", "v3"), (36, 71), (4000, 8000),
    ),
    "viola": Spec(
        "Strings/Viola Section/susvib",
        r"susvib_(?P<note>[A-G]#?)(?P<octave>\d)_(?P<layer>v\d)",
        24, ("v1", "v2"), (48, 79), (3500, 7000),
    ),
    "harp": Spec(
        "Strings/Harp",
        r"KSHarp_(?P<note>[A-G]#?)(?P<octave>\d)_(?P<layer>mf)",
        12, ("mf",), (38, 89), (4500, 9000), damp=0.5, rise=(0.009, 0.005),
    ),
    # Violas pizzicato, over the cellos of "pizz_low". The softer layer of both is plucked unevenly and close to the hiss.
    # D4 is left out: it starts 30 cents flat.
    "pizz": Spec(
        "Strings/Viola Section/pizz",
        r"pizz_(?!D3)(?P<note>[A-G]#?)(?P<octave>\d)_(?P<layer>v2)",
        24, ("v2",), (48, 79), (3200, 6500), damp=0.12, window=0.4, rise=(0.006, 0.004),
    ),
    # Not a part of the score either.
    "pizz_low": Spec(
        "Strings/Cello Section/pizzT",
        r"pizzT_(?P<note>[A-G]#?)(?P<octave>\d)_(?P<layer>v2)",
        24, ("v2",), (38, 65), (3200, 6500), window=0.4,
    ),
}  # fmt: skip


def read_sample(path: Path) -> tuple[int, Array]:
    """(rate, float32 stereo)"""
    x, rate = soundfile.read(path, dtype="float32", always_2d=True)
    return rate, np.repeat(x, 2, axis=1) if x.shape[1] == 1 else x[:, :2]


def hertz(midi: float) -> float:
    return 440 * 2 ** ((midi - 69) / 12)


def rms(x: Array) -> float:
    return float(np.sqrt(np.mean(np.square(x, dtype=np.float64))))


def envelope(x: Array, samples: int) -> Array:
    """RMS of both channels in a centred window."""
    power = np.square(x, dtype=np.float64).mean(axis=1)
    return np.sqrt(np.maximum(uniform_filter1d(power, max(1, samples), mode="nearest"), 0))


# --- which recordings to trust, and how far they are out of tune ---------------------------------------


@dataclass(frozen=True)
class Take:
    file: str
    midi: int
    layer: str
    cents: float
    onset: float  # seconds into the file
    end: float


def tuning(x: Array, rate: int, midi: int, spread: float, partials: int) -> float | None:
    """Cents away from `midi`, or None if the recording does not clearly have that pitch."""
    size = 1 << 19
    part = x.mean(axis=1)
    s = np.abs(np.fft.rfft(part * np.hanning(len(part)), size))
    cents, level = [], []
    for h in range(1, partials + 1):
        ideal = hertz(midi) * h * size / rate
        lo, hi = (round(ideal * 2 ** (c / 1200)) for c in (-60, 60))
        k = lo + int(np.argmax(s[lo:hi]))
        a, b, c = np.log(s[k - 1 : k + 2] + 1e-9)
        top = k + 0.5 * (a - c) / (a - 2 * b + c) if a - 2 * b + c < 0 else k
        cents.append(1200 * np.log2(top / ideal))
        level.append(s[k])
    each, weight = np.array(cents), np.array(level)
    # The ear follows the loud partials, so they decide. If they disagree with each other, or something else
    # is louder (a wood or room resonance beside the string), no tuning is right and a neighbour plays instead.
    middle = float((each * weight).sum() / weight.sum())
    if abs(middle) > 40 or np.abs(each - middle)[weight > 0.35 * weight.max()].max() > spread:
        return None
    if s[round(35 * size / rate) : round(hertz(midi) * 6 * size / rate)].max() > 1.7 * weight.max():
        return None
    return middle


def examine(part: str, path: Path, midi: int, layer: str) -> Take | None:
    rate, x = read_sample(path)
    heard = round(SPECS[part].window * rate)
    if part in HELD:
        env = envelope(x, round(0.05 * rate))
        level = np.median(env[: 6 * rate])
        onset = int(np.argmax(env > 0.5 * level)) / rate
        end = float(np.nonzero(env > 0.6 * level)[0][-1] / rate)
        cents = tuning(x[round((onset + 0.5) * rate) :][:heard], rate, midi, 16, 5)
    else:
        env = envelope(x, round(0.0015 * rate))
        onset = int(np.argmax(env > 0.3 * env[: round(0.6 * rate)].max())) / rate
        end = len(x) / rate
        # The overtones of a vibraphone bar (about 1:4:10) are no harmonics: the fundamental alone is the pitch.
        spread = 18 if midi < 45 or SPECS[part].window < 1 else 12
        cents = tuning(x[round((onset + 0.08) * rate) :][:heard], rate, midi, spread, SPECS[part].partials)
    return None if cents is None else Take(path.name, midi, layer, round(cents, 1), onset, end)


@cache
def takes(part: str) -> tuple[Take, ...]:
    """The usable recordings of an instrument. The analysis is kept in the build folder."""
    spec = SPECS[part]
    key = hashlib.sha256(SOURCE + MANIFEST.read_bytes() + repr(spec).encode()).hexdigest()[:16]
    kept = BUILD / f"takes-{key}.json"
    if kept.is_file():
        return tuple(Take(**t) for t in json.loads(kept.read_text("utf8")))
    out = []
    for path in sorted((SAMPLES / spec.folder).glob("*.wav")):
        m = re.search(spec.name, path.name)
        if not m or m["layer"] not in spec.layers:
            continue
        midi = spec.lowest_c + 12 * int(m["octave"]) + SHARP.index(m["note"])
        if spec.keys[0] <= midi <= spec.keys[1] and (take := examine(part, path, midi, m["layer"])):
            out.append(take)
    if not out:
        raise FileNotFoundError(f"no recordings of {part} in {SAMPLES}: run fetch_samples.py")
    BUILD.mkdir(parents=True, exist_ok=True)
    part_file = kept.with_suffix(f".{os.getpid()}")  # several processes may get here at once
    part_file.write_text(json.dumps([asdict(t) for t in out], indent=1), "utf8")
    part_file.replace(kept)
    return tuple(out)


def pick(part: str, midi: int, layer: str, turn: int) -> Take:
    """The nearest take. Two that are equally near play in turns."""
    every = takes(part)
    group = [t for t in every if t.layer == layer]
    if min(abs(t.midi - midi) for t in group) > 2:
        group = list(every)
    near = min(abs(t.midi - midi) for t in group)
    if near > 5:
        raise ValueError(f"{part} has no recording near {midi}")
    group = [t for t in group if abs(t.midi - midi) == near]
    return group[turn % len(group)]


# --- one recording at one pitch -------------------------------------------------------------------------


def load(part: str, take: Take, midi: int, lead: float) -> Array:
    """The take from `lead` seconds before its onset to its end, at 48 kHz, in tune, centred between the channels.

    The microphones stood close, so in the files the notes jump from side to side by up to 9 dB.
    """
    rate, x = read_sample(SAMPLES / SPECS[part].folder / take.file)
    x = x[max(0, round((take.onset - lead) * rate)) : round(take.end * rate)]
    head = x[: 2 * rate]
    side = [rms(head[:, c]) for c in (0, 1)]
    lean = db((60 - midi) / 30)  # low notes a little to the left, high ones to the right
    both = np.hypot(*side) / np.hypot(lean, 1 / lean)
    x = x * np.array([both * lean / side[0], both / lean / side[1]], np.float32)
    x = 0.8 * x + 0.2 * x[:, ::-1]  # narrower: the room adds the width
    speed = 2 ** ((midi - take.midi - take.cents / 100) / 12) * rate / SR
    step = Fraction(1 / speed).limit_denominator(700)
    return resample_poly(x, step.numerator, step.denominator, axis=0).astype(np.float32)


def cutoff(part: str, midi: int, v: float, bright: float) -> float:
    """Low-pass in hertz: a softer touch is a darker one, and the fundamental always passes."""
    middle, wide = SPECS[part].cut
    hz = middle * (wide / middle) ** (2 * bright - 1) * (max(v, 0.05) / 0.5) ** 0.7
    if part not in HELD:
        hz *= 2 ** ((midi - 62) / 36)
    return float(np.clip(hz, 1.6 * hertz(midi), 15_000))


AIR_DB = 16.0  # piano, above 3.8 kHz: the microphones heard little of it, and the hiss is far enough below
LEAD = 0.002  # seconds of the recording kept before the onset, under the fade-in


def sustain(x: Array, midi: int) -> Array:
    """Evens out how fast the keys of this upright die away: some lose 27 dB in a second, their neighbours 13.

    The common line is a slower one than the instrument's own, so that a phrase sings without a pedal of notes.
    """
    hop = SR // 100
    env = 20 * np.log10(np.maximum(envelope(x, round(0.25 * SR))[::hop], 1e-6))
    t = np.arange(len(env)) / 100
    drop = np.interp(midi, (33, 45, 61, 73, 90), (3, 4.5, 6, 7, 8))
    rate = np.interp(midi, (33, 45, 61, 73, 90), (1.8, 2, 2.6, 3.8, 5.5))
    wanted = env[10] - drop * (1 - np.exp(-np.maximum(t - 0.1, 0) / 0.4)) - rate * np.maximum(t - 0.1, 0)
    gain = np.clip(wanted - env, -4, 14) * np.clip((t - 0.1) / 0.4, 0, 1)
    gain = uniform_filter1d(uniform_filter1d(gain, 25, mode="nearest"), 25, mode="nearest")
    return x * db(np.interp(np.arange(len(x)) / hop, np.arange(len(gain)), gain)).astype(np.float32)[:, None]


def soften(x: Array, part: str, midi: int, v: float, bright: float) -> Array:
    """First order: a steeper filter muffles where felt only takes the edge off."""
    return lowpass(x, cutoff(part, midi, v, bright), 1)


def voiced(x: Array, midi: int) -> Array:
    """Moves the balance of fundamental and overtones towards a smooth line along the keyboard."""
    f = hertz(midi)
    part = x[round(0.02 * SR) : round(0.8 * SR)].mean(axis=1)
    s = np.square(np.abs(np.fft.rfft(part * np.hanning(len(part)))))
    split = round(1.45 * f * len(part) / SR)
    over = 10 * np.log10(s[split:].sum() / s[:split].sum())
    wanted = np.interp(midi, (52, 62, 73, 93), (-2, -10, -16, -25))
    return shelf(x, 1.45 * f, float(np.clip(0.7 * (wanted - over), -9, 4)), high=True)


def struck_level(part: str, x: Array, midi: int) -> float:
    """What a meter shows for the start of the note at v = 0.5, K-weighted."""
    if part != "vibes":
        heard = soften(x[: round(0.25 * SR)], part, midi, 0.5, 0.5)
        window = slice(round(LEAD * SR), round((LEAD + 0.2) * SR))
        # K weighting alone would call a low string quiet and turn it up until it booms.
        return max(rms(k_weight(heard)[window]), rms(heard[window]))
    # The fundamental only, from a straight line through its decay, so that the phase of the tremolo cannot matter.
    # A bar that starts with a peak of its own is judged by that.
    f = hertz(midi)
    env = envelope(k_weight(bandpass(x[: round(1.4 * SR)], f / 1.4, f * 1.4)), round(0.06 * SR))
    t = np.arange(round(0.1 * SR), round(1.2 * SR), 240)
    slope, start = np.polyfit(t / SR, np.log(env[t] + 1e-9), 1)
    return max(float(np.exp(start + 0.1 * slope)), rms(env[: round(0.2 * SR)]))


@lru_cache(maxsize=12)  # a few megabytes each; `play` goes through the notes by pitch
def struck(part: str, take: Take, midi: int) -> Array:
    """A whole ringing note at the reference level, unfiltered above."""
    x = load(part, take, midi, LEAD)
    x = highpass(x, 0.7 * hertz(midi), 4)  # below the string there is only the thump of the key
    if part == "piano":
        x = shelf(x, 170, -2.5, high=False)
        x = shelf(x, 3800, AIR_DB, high=True)
        x = sustain(x, midi)
        if midi >= 52:  # lower down the fundamental is hardly there to compare with
            x = voiced(x, midi)
    if part == "harp":  # high partials die first, and what is left up there under a long note is hiss
        dark = lowpass(x, max(2200, 4 * hertz(midi)))
        x = dark + (x - dark) * np.exp(-np.arange(len(x), dtype=np.float32) / (0.6 * SR))[:, None]
    x *= db(REFERENCE_DB) / struck_level(part, x, midi)
    fade = min(len(x), round(0.8 * SR))  # into the silence where the recording was cut
    x[-fade:] *= (np.cos(np.linspace(0, np.pi / 2, fade, dtype=np.float32)) ** 2)[:, None]
    return x


@lru_cache(maxsize=12)
def plucked(midi: int, turn: int) -> Array:
    """A pizzicato of cellos below and violas above, with both together around G3, at the reference level."""
    violas = float(np.clip((midi - 49) / 12, 0, 1)) * np.pi / 2
    shares = {"pizz_low": np.cos(violas), "pizz": np.sin(violas)}
    played = [struck(part, pick(part, midi, "v2", turn), midi) * np.float32(share) for part, share in shares.items() if share > 0.01]
    out = np.zeros((max(map(len, played)), 2), np.float32)
    for x in played:
        out[: len(x)] += x
    return out * np.float32(db(REFERENCE_DB) / struck_level("pizz", out, midi))


@dataclass(frozen=True)
class Contact:
    """The first moment of a struck note, hammer or mallet on the metal: where most of its brightness is."""

    above: float  # hertz; `level` is measured from here up
    level: float  # dB against the note, in the first 50 ms at v = 0.5 and `bright` 0.5
    decay: float  # time constant in seconds


CONTACTS = {"piano": Contact(4600, -15.2, 0.075), "vibes": Contact(2600, -24.0, 0.040)}


@lru_cache(maxsize=12)
def contact(part: str, take: Take, midi: int) -> Array:
    """What the note lacks of a bright attack, about even over the keys and gone before the tone is.

    It starts with `struck`. The filters shift no phase, so it adds to the note and does not hollow it out.
    """
    c = CONTACTS[part]
    n = round(7 * c.decay * SR)
    band = butter(2, [max(c.above, 1.5 * hertz(midi)), 10_500], "band", fs=SR, output="sos")
    start = slice(round(LEAD * SR), round((LEAD + 0.05) * SR))
    own = struck(part, take, midi)[:n]
    there = rms(sosfiltfilt(band, soften(own, part, midi, 0.5, 0.5), axis=0)[start])
    source = own if part == "piano" else load("mallet", pick("mallet", midi, "v2", 0), midi, LEAD)[:n]
    x = sosfiltfilt(band, source, axis=0).astype(np.float32)
    gain = max(0.0, db(REFERENCE_DB + c.level) - there) / rms(x[start])
    if part == "piano":
        gain = min(gain, db(16))  # a dull string stays a little duller than its neighbours: no hiss
    t = np.arange(len(x)) / SR - LEAD
    shape = np.exp(-np.maximum(t - 0.025, 0) / c.decay) * np.minimum(1, (len(x) - np.arange(len(x))) / 480)
    if part == "piano":  # felt gives way before it grips: the edge comes just after the tone, without a click
        shape *= 0.45 + 0.55 * np.sin(np.clip(t / 0.012, 0, 1) * np.pi / 2) ** 2
    return x * (gain * shape).astype(np.float32)[:, None]


@lru_cache(maxsize=6)
def bowed(part: str, take: Take, midi: int) -> Array:
    """The body of a held note at the reference level, without its swells: those belong to the score."""
    x = highpass(load(part, take, midi, 0.0), 0.7 * hertz(midi))
    env = envelope(x, round(0.3 * SR))
    x = x / np.maximum(env, 0.25 * np.median(env)).astype(np.float32)[:, None]
    if part == "viola":  # some notes were bowed 10 dB brighter than their neighbours
        edge = 20 * np.log10(rms(highpass(x, 3000)) / rms(x))
        x = shelf(x, 3000, float(np.clip(-20 - edge, -9, 0)), high=True)
    x *= db(REFERENCE_DB) / rms(k_weight(soften(x, part, midi, 0.5, 0.5)))
    return x


# --- notes ----------------------------------------------------------------------------------------------


def strike(part: str, midi: int, seconds: float, v: float, bright: float, turn: int) -> Array:
    """A struck or plucked note, held for `seconds` and then damped. The onset is LEAD after the start."""
    spec = SPECS[part]
    if part == "pizz":
        whole = plucked(midi, turn % 4)
    else:
        take = pick(part, midi, spec.layers[-1] if v >= spec.split else spec.layers[0], turn)
        whole = struck(part, take, midi)
    hold = round((LEAD + seconds) * SR)
    n = min(len(whole), hold + round(6 * spec.damp * SR))
    x = soften(whole[:n] * np.float32((v / 0.5) ** 2), part, midi, v, bright)
    if part in CONTACTS:  # struck harder, or with less felt, a note gains more edge than level
        edge = contact(part, take, midi)[:n]
        x[: len(edge)] += edge * np.float32((v / 0.5) ** 2.4 * 3 ** (bright - 0.5))
    if n > hold:
        x[hold:] *= np.exp(-np.arange(n - hold, dtype=np.float32) / (spec.damp * SR))[:, None]
        x[-240:] *= np.linspace(1, 0, len(x[-240:]), dtype=np.float32)[:, None]
    rise = round(float(np.interp(v, (0.3, 0.8), spec.rise)) * SR)
    x[:rise] *= (np.sin(np.linspace(0, np.pi / 2, len(x[:rise]), dtype=np.float32)) ** 2)[:, None]
    return x


def prolong(body: Array, total: int, rng: np.random.Generator) -> Array:
    """The body, taken up again from varying places for as long as the note lasts.

    Each join is laid where the waves agree best, and its fade allows for how well they do: no dip, no swell.
    """
    cross, search = round(0.9 * SR), round(0.02 * SR)
    start = int(rng.integers(round(0.15 * SR), round(0.45 * SR)))  # past the scratch of the bow
    out = np.zeros((total, 2), np.float32)
    first = body[start : start + total]
    if len(first) < total:
        first = first[: round(rng.uniform(0.85, 1) * len(first))]
    out[: len(first)] = first
    filled = len(first)
    up = np.sin(np.linspace(0, np.pi / 2, cross, dtype=np.float32))
    while filled < total:
        at = filled - cross
        tail = out[at:filled].mean(axis=1)
        best, place = -1.0, 0
        for s in rng.integers(round(0.05 * len(body)), round(0.5 * len(body)), 6):
            new = body[s : s + cross + search].mean(axis=1)
            fit = fftconvolve(new, tail[::-1], "valid")
            k = int(np.argmax(fit))
            r = float(fit[k] / (np.linalg.norm(tail) * np.linalg.norm(new[k : k + cross]) + 1e-9))
            if r > best:
                best, place = r, int(s) + k
        piece = body[place : place + round(rng.uniform(0.85, 1) * (len(body) - place))][: total - at].copy()
        n = min(cross, len(piece))
        even = 1 / np.sqrt(1 + 2 * best * up * up[::-1])
        out[at : at + n] *= (up[::-1] * even)[:n, None]
        piece[:n] *= (up * even)[:n, None]
        out[at : at + len(piece)] += piece
        filled = at + len(piece)
    return out


def bow(note: Note, turn: int) -> Array:
    """A held note with the attack, dynamics and release of the score."""
    spec = SPECS[note.part]
    fall = max(1, round(note.release * SR))
    total = round(note.frames * SPF) + fall
    points = note.dynamics or ((0.0, note.v),)
    level = np.interp(np.arange(total) / SPF, *zip(*points, strict=True)).astype(np.float32)
    # The louder layer comes in with the dynamic, as a bow leans into the string.
    lean = np.clip((level - 0.5) / 0.4, 0, 1) * np.float32(np.pi / 2)
    x = np.zeros((total, 2), np.float32)
    for index, weight in ((0, np.cos(lean)), (-1, np.sin(lean))):
        if weight.max() < 1e-3:
            continue
        body = bowed(note.part, pick(note.part, note.midi, spec.layers[index], turn), note.midi)
        rng = np.random.default_rng([SEED, note.midi, turn, index + 1])
        x += prolong(body, total, rng) * weight[:, None]
    x *= ((level / 0.5) ** 2)[:, None]
    x = soften(x, note.part, note.midi, float(level.max()), note.bright)
    rise = min(total, max(1, round(note.attack * SR)))
    x[:rise] *= (np.sin(np.linspace(0, np.pi / 2, rise, dtype=np.float32)) ** 2)[:, None]
    x[-fall:] *= (np.cos(np.linspace(0, np.pi / 2, fall, dtype=np.float32)) ** 2)[:, None]
    return x


def note(part: str, midi: int, seconds: float, v: float, bright: float = 0.5, turn: int = 0) -> Array:
    """One note, exact in time and level, starting at its onset. Its release follows after `seconds`."""
    if part in HELD:
        return bow(Note(part, midi, 0, seconds * SR / SPF, v, bright=bright), turn)
    return strike(part, midi, seconds, v, bright, turn)


def humanised(notes: list[Note]) -> list[tuple[Note, int, int]]:
    """(note with its played velocity and length, start in samples, turn), like hands rather than a grid.

    What starts together is moved together, by the same amount in every part, and is spread upwards a little.
    """
    chords: dict[int, list[Note]] = {}
    for n in notes:
        chords.setdefault(round(n.frame * SPF), []).append(n)
    out = []
    turns: Counter[int] = Counter()
    ringing: dict[int, int] = {}
    for at in sorted(chords, reverse=True):  # backwards, to know when a key is struck again
        chord = sorted(chords[at], key=lambda n: n.midi)
        rng = np.random.default_rng([SEED, at])
        shift = float(np.clip(rng.normal(0, 0.009), -0.022, 0.022))
        spread = np.concatenate([[0.0], np.cumsum(rng.uniform(0.002, 0.006, len(chord) - 1))])
        for n, late in zip(chord, spread - spread.mean(), strict=True):
            start = max(0, at + round((shift + float(late)) * SR))
            louder = float(rng.uniform(0.93, 1.07))
            frames = n.frames
            if n.part not in HELD:  # the same string cannot ring twice
                frames = min(frames, max(0.0, (ringing.get(n.midi, LENGTH) - start) / SPF))
                ringing[n.midi] = start
            played = Note(
                n.part, n.midi, n.frame, frames, n.v * louder, tuple((f, v * louder) for f, v in n.dynamics),
                n.bright, n.attack, n.release, n.role,
            )  # fmt: skip
            out.append((played, start, turns[n.midi]))
            turns[n.midi] += 1
    return out


def play(part: str, notes: list[Note]) -> Array:
    """The dry stereo bus of one instrument, (LENGTH, 2)."""
    out = np.zeros((LENGTH, 2), np.float32)
    # By pitch, because then a small cache of retuned recordings is enough.
    for n, start, turn in sorted(humanised([n for n in notes if n.part == part]), key=lambda e: (e[0].midi, e[2])):
        if part in HELD:
            x = bow(n, turn)
        else:
            x = strike(part, n.midi, n.frames * SPF / SR, n.v, n.bright, turn)
            start = max(0, start - round(LEAD * SR))
        room = out[start : start + len(x)]
        room += x[: len(room)]
    return out
