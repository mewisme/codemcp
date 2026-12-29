"""The polysynth: pad, pulse, lead and sub.

An oscillator reads single-cycle tables that already contain the ladder filter: one row per eighth of an octave of
cut-off, computed from partials times the filter's complex response. Moving the cut-off moves along the rows. So there is
no aliasing and no filter state, and the loudness of a note is known before it is rendered.
"""

import zlib
from collections.abc import Iterator, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from functools import lru_cache

import numpy as np
from scipy.ndimage import gaussian_filter1d
from scipy.signal import butter, sosfiltfilt

import tape
from common import FPS, LENGTH, SPF, SR, Array, Note, bandpass, db, k_weight

TABLE = 4096
LOWEST, HIGHEST, STEPS = -3, 8, 8  # rows: octaves of cut-off over the note, steps per octave
REFERENCE = db(-26)  # K-weighted RMS of a note at v 0.5, mean of both channels
STEP = {"pad": 240, "pulse": 48, "lead": 240, "sub": 240}  # samples between two control points
# Cut-off in Hz of middle C at bright 0, 0.5 and 1, and how far it follows the keyboard.
CUTOFF = {"pad": (450, 1480, 3900), "pulse": (530, 1130, 2900), "lead": (800, 1500, 2700)}
TRACKING = {"pad": 0.4, "pulse": 0.5, "lead": 0.5}
RESONANCE = {"left": 0.6, "right": 0.6, "edge": 0.6, "triangle": 0.3, "pluck": 0.7, "voice": 0.2}
ATTACK = {"pad": 0.25, "pulse": 0.0, "lead": 0.06, "sub": 0.04}  # seconds, for `note`
WANDER_RATE = 50  # Hz
APART = 0.75  # radians between the two channels, for every partial of the middle saw of the pad


# --- tables ------------------------------------------------------------------------------------------


def _hertz(midi: float | Array) -> float | Array:
    return 440 * 2 ** ((midi - 69) / 12)


def _partials(wave: str, count: int) -> Array:
    n = np.arange(1, count + 1)
    odd = n % 2 == 1
    triangle = np.where(odd, (-1.0) ** ((n - 1) // 2), 0) / n**2
    if wave in ("left", "right"):
        # One saw, wide without beating: each partial leads in one ear or the other, by the same angle, so both ears
        # hear a steady level and their sum loses the same little from every partial.
        lead = np.random.default_rng(5).choice([-0.5, 0.5], count) * (1 if wave == "left" else -1)
        return np.exp(1j * APART * lead) / n
    if wave == "edge":  # a saw with a thin fundamental: beats against it move the colour, not the level
        return n / (n**2 + 4)
    if wave == "triangle":
        return triangle
    if wave == "pluck":  # a triangle with some of a narrow pulse
        return triangle + 0.3 * np.sin(np.pi * n * 0.2) / n
    return triangle + 0.12 / n**2  # "voice": a triangle with a trace of even partials


@lru_cache(maxsize=None)
def _spectra(wave: str, count: int) -> Array:
    """Complex partials, one row per cut-off, behind a four-pole ladder with unity gain at 0 Hz."""
    cut = 2.0 ** (LOWEST + np.arange((HIGHEST - LOWEST) * STEPS + 1) / STEPS)
    s = 1j * np.arange(1, count + 1)[None] / cut[:, None]
    k = RESONANCE[wave]
    response = (1 + k) / ((1 + s) ** 4 + k)
    if wave == "pluck":  # the phase of a filter that closes this fast would bend the pitch
        response = np.abs(response)
    return _partials(wave, count) * response


@lru_cache(maxsize=None)
def _tables(wave: str, count: int) -> Array:
    rows = _spectra(wave, count)
    bins = np.zeros((len(rows), TABLE // 2 + 1), complex)
    bins[:, 1 : count + 1] = rows * TABLE / 2j
    waves = np.fft.irfft(bins, axis=1)
    # Two guard samples: a phase just below 1 may round up to 1.
    return np.concatenate([waves, waves[:, :2]], axis=1).astype(np.float32)


@lru_cache(maxsize=1)
def _k_response() -> Array:
    """Power response of the K weighting, one value per Hz."""
    impulse = np.zeros((SR, 1), np.float32)
    impulse[0] = 1
    return np.abs(np.fft.rfft(k_weight(impulse)[:, 0].astype(np.float64))) ** 2


class Bank:
    """The tables of one waveform for one note, and how loud each row is there."""

    def __init__(self, wave: str, hz: float, top: float = 10_000, width: float = 0) -> None:
        # The same number of partials for a few neighbouring notes, so that they share the tables.
        count = min(400, max(3, int(top / 2 ** (np.ceil(np.log2(hz) * 3) / 3))))
        self.hz = hz
        self.table = _tables(wave, count)
        n = np.arange(1, count + 1)
        heard = np.interp(n * hz, np.arange(SR // 2 + 1), _k_response())
        if width:  # a pulse made of two saws
            heard = heard * 4 * np.sin(np.pi * n * width) ** 2
        self.power = (np.abs(_spectra(wave, count)) ** 2) @ heard / 2

    def row(self, cutoff: Array) -> Array:
        """`cutoff` is log2 Hz."""
        return np.clip((cutoff - np.log2(self.hz) - LOWEST) * STEPS, 0, len(self.table) - 1.01)

    def loudness(self, cutoff: Array) -> Array:
        """K-weighted power at amplitude 1."""
        return np.interp(self.row(cutoff), np.arange(len(self.power)), self.power)


def _between(curve: Array, step: int) -> Array:
    """Control points to samples, straight lines between them."""
    ramp = np.arange(step, dtype=np.float32) / step
    start = curve[:-1, None].astype(np.float32)
    return (start + np.diff(curve)[:, None].astype(np.float32) * ramp).reshape(-1)


def _oscillate(table: Array, hz: Array, rows: Array, phase: float, step: int, width: Array | None = None) -> Array:
    """One oscillator, all curves at control points. With `width` it is a pulse: two saws, that far apart."""
    inc = hz / SR
    travelled = np.concatenate([[0.0], np.cumsum((inc[:-1] + inc[1:]) / 2 * step)])
    start = (phase + travelled) % 1
    i = np.arange(step, dtype=np.float32)
    flat = table.reshape(-1)
    stride = table.shape[1]
    out = np.empty((len(hz) - 1, step), np.float32)
    many = max(1, 12_000 // step)  # stay inside the processor cache
    for a in range(0, len(out), many):
        z = slice(a, min(a + many, len(out)))
        n = slice(a + 1, z.stop + 1)
        turn = start[z, None].astype(np.float32) + inc[z, None].astype(np.float32) * i
        turn += ((inc[n] - inc[z]) / (2 * step))[:, None].astype(np.float32) * (i * i)
        row = rows[z, None].astype(np.float32) + ((rows[n] - rows[z]) / step)[:, None].astype(np.float32) * i
        whole = row.astype(np.intp)
        row -= whole
        whole *= stride

        def read(p: Array) -> Array:
            p = (p - np.floor(p)) * TABLE
            at = p.astype(np.intp)
            p -= at.astype(np.float32)
            at += whole
            low = flat.take(at)
            low += (flat.take(at + 1) - low) * p
            at += stride
            high = flat.take(at)
            high += (flat.take(at + 1) - high) * p
            return low + (high - low) * row

        value = read(turn)
        if width is not None:
            apart = width[z, None].astype(np.float32) + ((width[n] - width[z]) / step)[:, None].astype(np.float32) * i
            value -= read(turn + apart)
        out[z] = value
    return out.reshape(-1)


# --- slow movement and envelopes ---------------------------------------------------------------------


@lru_cache(maxsize=1)
def _wander_tape() -> Array:
    """Ten minutes of noise between 0.05 and 0.5 Hz, RMS 1."""
    x = np.random.default_rng(1971).standard_normal(600 * WANDER_RATE)
    x = sosfiltfilt(butter(1, [0.05, 0.5], "band", fs=WANDER_RATE, output="sos"), x)
    return x / x.std()


def _wander(rng: np.random.Generator, points: int, step: int) -> Array:
    source = _wander_tape()
    at = rng.uniform(0, len(source)) + np.arange(points) * step / SR * WANDER_RATE
    return np.interp(at, np.arange(len(source)), source, period=len(source))


@lru_cache(maxsize=None)
def _noise(lo: float, hi: float) -> Array:
    """Twenty seconds of stereo breath, K-weighted RMS 1."""
    x = bandpass(np.random.default_rng(int(lo)).standard_normal((20 * SR, 2)), lo, hi, 1)[SR:]
    return x / np.sqrt(np.mean(k_weight(x) ** 2))


def _breath(rng: np.random.Generator, level: Array, step: int, lo: float, hi: float) -> Array:
    source = _noise(lo, hi)
    at = (int(rng.integers(len(source))) + np.arange((len(level) - 1) * step)) % len(source)
    return source[at] * _between(level, step)[:, None]


def _rise(t: Array, seconds: float) -> Array:
    return np.sin(np.pi / 2 * np.clip(t / seconds, 0, 1)) ** 2


def _fall(t: Array, seconds: float) -> Array:
    """About -45 dB after `seconds`, silent and flat at 1.25 times that."""
    x = np.clip(t / (1.25 * seconds), 0, 1)
    return np.exp(-3.5 * x) * np.cos(np.pi / 2 * x) ** 2


def _velocity(n: Note, t: Array) -> Array:
    points = n.dynamics or ((0, n.v),)
    if points[0][0] > 0:
        points = ((0, n.v), *points)
    return np.interp(t * FPS, [p[0] for p in points], [p[1] for p in points])


def _cutoff(n: Note, v: float | Array) -> float | Array:
    """log2 Hz. A louder note is a little more open."""
    base = np.interp(n.bright, (0, 0.5, 1), np.log2(CUTOFF[n.part]))
    return base + TRACKING[n.part] * (n.midi - 60) / 12 + 0.8 * (v - 0.5)


def _gain(v: float | Array) -> float | Array:
    return REFERENCE * (v / 0.5) ** 2


def _times(seconds: float, step: int) -> Array:
    return np.arange(int(np.ceil(seconds * SR / step)) + 1) * step / SR


def _settle(out: Array, power: Array, step: int) -> None:
    """Holds each channel to the planned K-weighted power, given at control points.

    Detuned oscillators drift in and out of phase. This follows them over about half a second, so the
    colour still moves but the level does not.
    """
    heard = (k_weight(out) ** 2).reshape(-1, step, 2).mean(axis=1)
    slow = 0.17 * SR / step
    plan = gaussian_filter1d((power[:-1] + power[1:]) / 2, slow, mode="constant")
    heard = gaussian_filter1d(heard, slow, axis=0, mode="constant")
    gain = np.sqrt((plan[:, None] + 1e-14) / (heard + 1e-14)).clip(0.3, 3)
    for ch in range(2):
        out[:, ch] *= _between(np.append(gain[:, ch], gain[-1, ch]), step)


def _beside(out: Array, mono: Array, left: float, right: float) -> None:
    """Adds with a gain per channel, scaled to keep the mean power. Opposite signs cancel out of the sum of both ears."""
    scale = np.sqrt(2 / (left**2 + right**2))
    out[:, 0] += mono * np.float32(left * scale)
    out[:, 1] += mono * np.float32(right * scale)


def _place(out: Array, mono: Array, pan: float) -> None:
    """Adds at -1 left to 1 right, with the same power everywhere."""
    angle = (pan + 1) * np.pi / 4
    out[:, 0] += mono * np.float32(np.sqrt(2) * np.cos(angle))
    out[:, 1] += mono * np.float32(np.sqrt(2) * np.sin(angle))


# --- voices ------------------------------------------------------------------------------------------


def _pad(n: Note, rng: np.random.Generator, side: int) -> Array:
    """One saw in the middle, two saws and a pulse around it, a triangle an octave below and some breath.

    The middle saw carries the note and most of its width, by phase alone. The others are quiet, nearly opposite in the
    two channels and thin at the bottom: they beat in the upper partials, so the colour moves and the level stays.
    """
    step = STEP["pad"]
    held = n.frames / FPS
    attack, release = max(n.attack, 0.02), max(n.release, 0.05)
    t = _times(held + 1.25 * release, step)
    v = _velocity(n, t)
    fall = _fall(t - held, release)
    level = _rise(t, attack) * fall
    hz = _hertz(n.midi)

    settled = _cutoff(n, v)
    opening = 1.4 * (1 - _rise(t, 1.8 * attack + 0.1)) + 0.9 * (1 - fall)
    steady = settled - opening
    moving = steady + 0.13 * _wander(rng, len(t), step) + rng.normal(0, 0.06)

    # Low notes stay close to one oscillator: slow beating there is heard as an unsteady level.
    low = np.clip((52 - n.midi) / 12, 0, 1)
    spread = rng.uniform(5, 8.5) * (1 - 0.6 * low)
    amps = np.array([0.24 * (1 - 0.6 * low), 0.13, 1.0, 0.24 * (1 - 0.6 * low)])
    cents = np.array([-spread, -spread / 2, 0, spread]) + rng.normal(0, 0.4, 4)
    cents -= np.average(cents, weights=amps**2)
    sides = ((1, -0.6), (-0.8 * side, 1 * side), (0, 0), (-0.6, 1))

    middle = rng.uniform(0.34, 0.42)
    ears = [Bank("left", hz), Bank("right", hz)][::side]
    edge, pulse = Bank("edge", hz), Bank("edge", hz, width=middle)
    banks = (edge, pulse, ears[0], edge)
    under = Bank("triangle", hz / 2)
    deep = 0.3 * np.clip((n.midi - 46) / 14, 0, 1)
    power = sum(a**2 * b.loudness(settled) for a, b in zip(amps, banks, strict=True))
    power = power + deep**2 * under.loudness(settled)
    gain = _gain(v) * level / np.sqrt(power)

    out = np.zeros(((len(t) - 1) * step, 2), np.float32)
    for i, amp in enumerate(amps):
        # The middle one is the pitch one hears.
        drift = rng.uniform(1.2, 2.2) * (0.6 if i == 2 else 1) * _wander(rng, len(t), step)
        tuned = hz * 2 ** ((cents[i] + drift) / 1200)
        rows = edge.row(moving + 0.07 * _wander(rng, len(t), step))
        width = middle + 0.03 * _wander(rng, len(t), step) if i == 1 else None
        phase = rng.random()
        curve = _between(amp * gain * (1 + 0.04 * _wander(rng, len(t), step)), step)
        if i == 2:
            for ch, ear in enumerate(ears):
                out[:, ch] += _oscillate(ear.table, tuned, rows, phase, step) * curve
        else:
            _beside(out, _oscillate(edge.table, tuned, rows, phase, step, width) * curve, *sides[i])
    if deep:
        tuned = hz / 2 * 2 ** (1.2 * _wander(rng, len(t), step) / 1200)
        x = _oscillate(under.table, tuned, under.row(moving), rng.random(), step)
        _place(out, x * _between(deep * gain, step), 0)
    # Planned without the wandering of the filter: that changes the colour of a held note, not its level.
    planned = sum(a**2 * b.loudness(steady) for a, b in zip(amps, banks, strict=True))
    _settle(out, gain**2 * (planned + deep**2 * under.loudness(steady)), step)
    out += _breath(rng, db(-29) * _gain(v) * level * 2 ** (-0.5 * opening), step, 300, 2200)
    return out


def _pulse(n: Note, rng: np.random.Generator, side: int) -> Array:
    """A muted pluck: two oscillators through a filter that closes faster than the note fades."""
    step = STEP["pulse"]
    decay = float(np.clip(0.25 + 0.55 * n.frames / FPS, 0.25, 0.9)) * rng.uniform(0.93, 1.07)
    decay *= 2 ** (-(n.midi - 67) / 48)  # shorter strings
    t = _times(2.4 * decay, step)
    tau = decay / 3
    level = _rise(t, rng.uniform(0.006, 0.012)) * (0.78 * np.exp(-t / tau) + 0.22 * np.exp(-t / (2.6 * tau)))
    level *= 1 - _rise(t - 1.5 * decay, 0.9 * decay)

    hz = _hertz(n.midi)
    bank = Bank("pluck", hz)
    cut = _cutoff(n, n.v) + rng.normal(0, 0.12) - 0.5 + 1.5 * np.exp(-t / (0.6 * tau))
    # Both oscillators start almost together, or some notes would lose their fundamental.
    second, phase = 0.45, rng.random()
    first = t < 0.2
    power = (1 + second) ** 2 * np.mean(level[first] ** 2 * bank.loudness(cut[first]))
    gain = _gain(n.v) * level / np.sqrt(power)

    out = np.zeros(((len(t) - 1) * step, 2), np.float32)
    pan = side * rng.uniform(0.12, 0.34)
    apart = min(rng.uniform(2.5, 4), 1300 / hz)  # cents, too close to beat within the note
    for amp, cents, shift, where in ((1, -apart * 0.3, 0, pan), (second, apart * 0.7, rng.uniform(-0.05, 0.05), -pan)):
        tuned = hz * 2 ** ((cents + 1.2 * _wander(rng, len(t), step)) / 1200)
        x = _oscillate(bank.table, tuned, bank.row(cut), phase + shift, step)
        _place(out, x * _between(amp * gain, step), where)
    out += _breath(rng, db(-30) * _gain(n.v) * np.exp(-t / 0.05) * _rise(t, 0.008), step, 500, 2500)
    return out


def _lead(phrase: Sequence[Note], rng: np.random.Generator) -> Array:
    """One singing voice for a whole phrase: notes that touch are joined by a glide, not by a new attack."""
    step = STEP["lead"]
    first, last = phrase[0], phrase[-1]
    starts = [(n.frame - first.frame) / FPS for n in phrase]
    end = starts[-1] + last.frames / FPS
    release = max(last.release, 0.08)
    t = _times(end + 1.25 * release, step)

    line = np.full(len(t), float(first.midi))
    depth, level, loud, cut = np.zeros((4, len(t)))
    joint = np.ones(len(t))
    hz_low = _hertz(min(n.midi for n in phrase))
    cents = np.array([-1.0, 0, 1.0]) * rng.uniform(3, 5)
    amps = np.array([0.09, 1.0, 0.09])
    for i, (n, at) in enumerate(zip(phrase, starts, strict=True)):
        here = slice(int(np.ceil(at * SR / step)), None)
        since = t[here] - at
        v = _velocity(n, since)
        if i:
            x = np.clip(since / rng.uniform(0.035, 0.06), 0, 1)
            before = phrase[i - 1].midi
            line[here] = before + (n.midi - before) * x * x * (3 - 2 * x)
            joint *= 1 - 0.16 * np.exp(-(((t - at - 0.01) / 0.022) ** 2))
        depth[here] = rng.uniform(5, 8) * _rise(since - 0.5, 0.7)
        cut[here] = _cutoff(n, v)
        bank = Bank("voice", _hertz(n.midi), 4500)
        loud[here] = _gain(v)
        level[here] = loud[here] / np.sqrt((amps**2).sum() * bank.loudness(cut[here]))
    # Steps from note to note become short slopes.
    soft = 0.018 * SR / step
    level, cut = gaussian_filter1d(level, soft, mode="nearest"), gaussian_filter1d(cut, soft, mode="nearest")
    depth = gaussian_filter1d(depth, 3 * soft, mode="nearest")

    attack = max(first.attack, 0.03)
    fall = _fall(t - end, release)
    shape = _rise(t, attack) * fall
    level *= shape * joint
    cut += 0.08 * _wander(rng, len(t), step) - 0.8 * (1 - _rise(t, 1.6 * attack + 0.05)) - 0.5 * (1 - fall)
    rate = 4.6 * (1 + 0.04 * _wander(rng, len(t), step))
    vibrato = depth * np.sin(2 * np.pi * (rng.random() + np.cumsum(rate) * step / SR))

    voice = Bank("voice", hz_low, 4500)
    rows = np.clip((cut - np.log2(_hertz(line)) - LOWEST) * STEPS, 0, len(voice.table) - 1.01)
    out = np.zeros(((len(t) - 1) * step, 2), np.float32)
    # The quiet pair is opposite in the two channels: width without a change of level.
    for amp, off, right in zip(amps, cents, (-1, 1, -1), strict=True):
        drift = 1.1 * _wander(rng, len(t), step)
        tuned = _hertz(line + (off + drift + vibrato) / 100)
        x = _oscillate(voice.table, tuned, rows, rng.random(), step)
        _beside(out, x * _between(amp * level * (1 + 0.03 * _wander(rng, len(t), step)), step), 1, right)
    _settle(out, (loud * shape * joint) ** 2, step)
    air = 1 + 2.2 * np.exp(-((t / (attack + 0.05)) ** 2))
    for at in starts[1:]:
        air += 0.9 * np.exp(-(((t - at) / 0.04) ** 2))
    out += _breath(rng, db(-32) * loud * shape * air, step, 700, 2200)
    return out


def _sub(n: Note, _rng: np.random.Generator, _side: int) -> Array:
    """A sine with a trace of the second and third partial. No drift: the ground of the harmony is exact."""
    step = STEP["sub"]
    held = n.frames / FPS
    t = _times(held + 1.25 * n.release, step)
    v = _velocity(n, t)
    hz = _hertz(n.midi)
    warm = np.sqrt(np.clip(v, 0, 1) / 0.5)
    amps = (np.ones(len(t)), 0.13 * warm, 0.05 * warm)
    heard = np.interp(hz * np.arange(1, 4), np.arange(SR // 2 + 1), _k_response())
    power = sum(a**2 * k for a, k in zip(amps, heard, strict=True)) / 2
    gain = _gain(v) / np.sqrt(power) * _rise(t, max(n.attack, 0.03)) * _fall(t - held, n.release)
    # The phase counts from the start of the film, so a repeated note joins the tail of the one before.
    at = round(n.frame * SPF) + np.arange((len(t) - 1) * step, dtype=np.float64)
    turn = at * (hz / SR) % 1 * 2 * np.pi
    x = sum(np.sin(k * turn).astype(np.float32) * _between(a * gain, step) for k, a in enumerate(amps, 1))
    return np.repeat(x[:, None], 2, axis=1)


# --- parts -------------------------------------------------------------------------------------------


def _phrases(notes: Sequence[Note]) -> list[list[Note]]:
    """Lead notes that touch or overlap by up to 0.25 s form one phrase. More overlap means two voices."""
    phrases: list[list[Note]] = []
    for n in notes:
        for phrase in phrases:
            late = n.frame - (phrase[-1].frame + phrase[-1].frames)
            if -0.25 * FPS <= late <= 0.03 * FPS and n.frame - phrase[-1].frame > 0.06 * FPS:
                phrase.append(n)
                break
        else:
            phrases.append([n])
    return phrases


def _alone(notes: Sequence[Note]) -> Iterator[Note]:
    """The sub has one voice: a note makes way for the next one."""
    for n, after in zip(notes, [*notes[1:], None], strict=True):
        release = min(max(n.release, 0.06), 0.5)
        if after:
            gap = (after.frame - n.frame) / FPS
            n = replace(n, frames=min(n.frames, gap * FPS))
            release = min(release, max(0.09, gap - n.frames / FPS))
        yield replace(n, release=release)


def _generator(n: Note, turn: int = 0) -> np.random.Generator:
    """From the note itself, so that an edit elsewhere in the score changes nothing here."""
    return np.random.default_rng(zlib.crc32(f"{n.part} {n.midi} {n.frame:.2f} {turn}".encode()))


def _human(n: Note, rng: np.random.Generator) -> Note:
    late = float(np.clip(rng.normal(0, 0.007), -0.016, 0.016)) * FPS if n.part in ("pulse", "lead") else 0
    amount = {"pad": 0.03, "sub": 0.02}.get(n.part, 0.06)
    k = rng.uniform(1 - amount, 1 + amount)
    return replace(n, frame=max(0, n.frame + late), v=n.v * k, dynamics=tuple((f, v * k) for f, v in n.dynamics))


VOICES = {"pad": _pad, "pulse": _pulse, "sub": _sub}


def _render(part: str, notes: Sequence[Note]) -> Iterator[tuple[float, Array]]:
    """(film frame, audio) of every note or phrase."""
    if part == "lead":
        for phrase in _phrases(notes):
            rng = _generator(phrase[0])
            played = [_human(n, _generator(n, 1)) for n in phrase]
            yield played[0].frame, _lead(played, rng)
        return

    def one(i: int, n: Note) -> tuple[float, Array]:
        rng = _generator(n)
        played = _human(n, rng)
        return played.frame, VOICES[part](played, rng, 1 if i % 2 else -1)

    mine = list(_alone(notes) if part == "sub" else notes)
    if part != "pad":
        yield from map(one, range(len(mine)), mine)
        return
    # NumPy releases the lock in its long loops, and the pad is most of the work. Results come back in order.
    with ThreadPoolExecutor(4) as pool:
        yield from pool.map(one, range(len(mine)), mine)


def play(part: str, notes: Sequence[Note]) -> Array:
    """The dry stereo bus of one part, with its colour."""
    bus = np.zeros((LENGTH, 2), np.float32)
    mine = sorted((n for n in notes if n.part == part), key=lambda n: (n.frame, n.midi))
    for frame, x in _render(part, mine):
        a = round(frame * SPF)
        x = x[: max(0, LENGTH - a)]
        bus[a : a + len(x)] += x
    return tape.colour(bus, part)


def note(part: str, midi: int, seconds: float, v: float, bright: float = 0.5, turn: int = 0) -> Array:
    """One note from its onset, with release and colour. `turn` picks another take."""
    n = Note(part, midi, 0, seconds * FPS, v, (), bright, ATTACK[part], 0.35)
    rng = _generator(n, turn)
    x = _lead([n], rng) if part == "lead" else VOICES[part](n, rng, 1 if turn % 2 else -1)
    return tape.colour(np.concatenate([x, np.zeros((SR // 25, 2), np.float32)]), part)
