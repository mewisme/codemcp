"""Performs the score, seats it in the room, mixes it and writes every file. Same input, same bytes.

    python fetch_samples.py && python render.py && python analyse.py

Exactness: every stem is rounded to 24-bit integers after the bus compressor's gain has been applied to
it, so music = sum of its stems, sfx = foley + ambience, and music + sfx is the pre-limiter mix to the
last bit. mix.wav is that sum multiplied by the limiter's gain.
"""

import os
import sys
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass

import numpy as np
from scipy.ndimage import minimum_filter1d
from scipy.signal import resample_poly

import bell
import foley
from clock import CUES, FRAMES, LENGTH, PUBLIC, SPF, SR, STEMS
from dsp import Array, bell_eq, db, highpass, integrated, lowpass, quantise, shelf, to_db, true_peak, write_wav
from export import write_midi, write_table
from room import place
from sampler import Player, velocity_gain
from score import Note, compose

TARGET_LUFS = -16.8
CEILING_DBTP = -1.3
MAX_COMPRESSION_DB = 2.0


@dataclass(frozen=True)
class Chair:
    """How one part is treated between its samples and the mix."""

    stem: str
    seat: str
    gain: float  # dB
    cut: float  # high-pass, Hz
    bright: float  # low-pass at velocity 0.5
    damp: float  # release of struck notes, seconds
    width: float
    near: float
    room: float
    hall: float = 0.0
    treble: float = 0.0  # gentle shelf above 3 kHz, dB
    box: float = 0.0  # broad cut around 300 Hz, where a group in a room piles up, dB


CHAIRS = {
    "piano": Chair("piano", "piano", -1.5, 40, 3000, 0.12, 0.55, 0.55, 0.20, 0.05, 0.0, -2.0),
    "violin": Chair("strings", "violin", -5.0, 190, 6500, 0, 0.6, 0.6, 0.24, 0.20, -1.0, -1.0),
    "solo": Chair("strings", "solo", -4.0, 300, 4800, 0, 0.4, 0.6, 0.26, 0.26, -2.0),
    "viola": Chair("strings", "viola", -4.5, 120, 5600, 0, 0.6, 0.6, 0.24, 0.20, -0.5, -2.0),
    "cello": Chair("strings", "cello", -5.0, 65, 4500, 0, 0.55, 0.55, 0.20, 0.16, 0.0, -2.5),
    "arco": Chair("bass", "bass", -9.5, 38, 1500, 0, 0.3, 0.40, 0.10, 0.06),
    "pizz_violin": Chair("pizz", "violin", -2.0, 170, 8000, 0.10, 0.6, 0.65, 0.24, 0.07, -0.5),
    "pizz_viola": Chair("pizz", "viola", -3.0, 110, 6500, 0.10, 0.6, 0.6, 0.22, 0.05, 0.0, -2.0),
    "pizz_cello": Chair("pizz", "cello", -3.0, 70, 5200, 0.12, 0.6, 0.55, 0.20, 0.05, 0.0, -1.5),
    "harp": Chair("pizz", "harp", -2.5, 75, 7500, 0.14, 0.7, 0.6, 0.26, 0.12, 0.0, -1.5),
    "bass": Chair("bass", "bass", -4.0, 38, 2600, 0.14, 0.3, 0.40, 0.11, 0.0),
    "glock": Chair("mallets", "glock", -6.0, 500, 9000, 0.6, 0.5, 0.7, 0.32, 0.20, -3.0),
    "marimba": Chair("mallets", "marimba", -4.0, 110, 5500, 0.12, 0.6, 0.65, 0.24, 0.06, -0.5),
}
STEM_NAMES = ("piano", "strings", "pizz", "bass", "mallets", "percussion", "bell", "foley", "ambience")
SFX = ("foley", "ambience")


def play(part: str, notes: list[Note]) -> tuple[str, Array]:
    """One part, dry performance to seated sound, with the name of its stem."""
    if part == "wood":
        return "percussion", wood(notes)
    if part == "bell":
        return "bell", place(bell.render() * db(-21.0), "bell", 0.5, 0.6, 0.24, 0.22)
    if part == "foley":
        return "foley", sum(place(highpass(bus, 45) * db(-2.5), seat, 0.7, 0.7, 0.55 if seat == "far" else 0.16, 0.0) for seat, bus in foley.render().items())
    if part == "ambience":
        return "ambience", foley.ambience()
    chair = CHAIRS[part]
    player = Player(part, 1000 + list(CHAIRS).index(part))
    for n in notes:
        if n.dynamics:
            player.bow(n.midi, n.frame, n.frames, list(n.dynamics), n.attack, n.release, n.exact, chair.bright)
        else:
            player.strike(n.midi, n.frame, n.frames, n.v, n.exact, chair.bright, chair.damp)
    dry = highpass(player.out, chair.cut) * db(chair.gain)
    if chair.treble:
        dry = shelf(dry, 3000, chair.treble, high=True)
    if chair.box:
        dry = bell_eq(dry, 300, chair.box, 0.7)
    return chair.stem, place(dry, chair.seat, chair.width, chair.near, chair.room, chair.hall)


def perform(notes: list[Note]) -> dict[str, Array]:
    parts = [*CHAIRS, "wood", "bell", "foley", "ambience"]
    stems = {name: np.zeros((LENGTH, 2)) for name in STEM_NAMES}
    with ProcessPoolExecutor(min(8, os.cpu_count() or 1)) as pool:
        # `map` keeps the order, so the sums are the same whatever finishes first.
        for stem, sound in pool.map(play, parts, [[n for n in notes if n.part == p] for p in parts]):
            stems[stem] += sound
    return stems


def wood(notes: list[Note]) -> Array:
    """Fingertip on a wood block, tuned from F6 down to D6 so that it belongs to the key."""
    rng = np.random.default_rng(77)
    dry = np.zeros((LENGTH, 2))
    for i, n in enumerate(notes):
        x = foley.speeded(foley.recording(f"{foley.WOOD}/wood_click_pp_{1 + i % 3}.wav"), foley.hz(n.midi) / 1376)
        x = lowpass(x[: round(0.16 * SR)], 3000)
        v = n.v * rng.uniform(0.88, 1.12)
        start = round(n.frame * SPF + np.clip(rng.normal(0, 0.003), -0.008, 0.008) * SR)
        dry[start : start + len(x)] += x / np.abs(x).max() * velocity_gain(v)
    return place(dry * db(-25), "wood", 0.5, 0.8, 0.30, 0.0)


def bus_gain(mix: Array) -> Array:
    """Slow, soft 1.7:1 glue. Never more than 2 dB, so the quiet page stays quiet."""
    hop = 240
    power = (highpass(mix, 90) ** 2).mean(axis=1)
    blocks = power[: len(power) // hop * hop].reshape(-1, hop).mean(axis=1)
    attack, release = np.exp(-hop / SR / 0.030), np.exp(-hop / SR / 0.280)
    state, level = 0.0, np.zeros(len(blocks))
    for i, p in enumerate(blocks):
        k = attack if p > state else release
        state = k * state + (1 - k) * p
        level[i] = state
    over = 10 * np.log10(np.maximum(level, 1e-12)) + 19.0
    knee = 6.0
    reduction = np.where(over <= -knee / 2, 0, np.where(over >= knee / 2, over, (over + knee / 2) ** 2 / (2 * knee)))
    reduction = np.minimum(reduction * (1 - 1 / 1.7), MAX_COMPRESSION_DB)
    curve = np.interp(np.arange(len(mix)), (np.arange(len(blocks)) + 0.5) * hop, reduction)
    return 10 ** (-curve / 20)


def limiter_gain(mix: Array) -> Array:
    """Look-ahead true-peak limiter: 3 ms hold, smoothed, 60 ms release."""
    peak = np.max([np.abs(resample_poly(mix[:, c], 4, 1)).reshape(-1, 4).max(axis=1) for c in range(2)], axis=0)
    need = np.minimum(1.0, db(CEILING_DBTP) / np.maximum(peak, 1e-9))
    look = round(0.003 * SR)
    held = minimum_filter1d(need, 2 * look + 1)
    if held.min() >= 1.0:
        return held
    release = np.exp(-1 / (0.060 * SR))
    gain, state = np.empty_like(held), 1.0
    for i, h in enumerate(held):
        state = h if h < state else 1 - (1 - state) * release if h >= 1 else min(h, 1 - (1 - state) * release)
        gain[i] = state
    window = np.hanning(2 * look + 1)
    return np.minimum(np.convolve(np.pad(gain, look, mode="edge"), window / window.sum(), "valid"), 1.0)


def fade_out() -> Array:
    """From `fadeOut` to the last frame, reaching true silence two frames before the end."""
    x = np.clip((np.arange(LENGTH) / SPF - CUES["fadeOut"]) / (FRAMES - 2 - CUES["fadeOut"]), 0, 1)
    return np.cos(x * np.pi / 2) ** 2


def main() -> None:
    notes = compose()
    write_midi(notes)
    write_table(notes)
    stems = perform(notes)
    end = fade_out()[:, None]
    stems = {k: v * end for k, v in stems.items()}

    # Loudness and compression depend on each other: three rounds settle within a hundredth of a decibel.
    raw = sum(stems.values())
    level = db(TARGET_LUFS - integrated(raw))
    for _ in range(3):
        glue = bus_gain(raw * level)
        level *= db(TARGET_LUFS - integrated(raw * level * glue[:, None]))
    total = (glue * level)[:, None]

    fixed = {k: quantise(v * total) for k, v in stems.items()}
    music = sum(v for k, v in fixed.items() if k not in SFX)
    sfx = sum(fixed[k] for k in SFX)
    both = music + sfx
    limit = limiter_gain(both / (1 << 23))
    mix = np.round(both * limit[:, None]).astype(np.int64)

    for name, samples in fixed.items():
        write_wav(STEMS / f"{name}.wav", samples)
    write_wav(PUBLIC / "music.wav", music)
    write_wav(PUBLIC / "sfx.wav", sfx)
    write_wav(PUBLIC / "mix.wav", mix)
    out = mix / (1 << 23)
    print(
        f"{len(notes)} notes, {LENGTH} samples, {integrated(out):.2f} LUFS, {true_peak(out):.2f} dBTP, "
        f"compressor up to {-to_db(glue.min()):.2f} dB, limiter up to {-to_db(limit.min()):.2f} dB on {np.mean(limit < 0.999) * 100:.2f} % of samples"
    )


if __name__ == "__main__":
    sys.exit(main())
