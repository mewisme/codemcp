"""Rebuilds the whole sound of the film: samples, score, performance, effects, master, files, measurements.

    python audio/mix.py [--fresh] [--fixture-sounds]

Exactness: one gain curve is applied to every bus and each stem is rounded to 24 bits after it, so
piano + synth + percussion + texture = music and music + effects = mix to the last bit.

The timeline and the list of sounds are read once, before anything else. This process and its workers use
copies, so a film that is edited during a build cannot reach half of it. `mix.json` next to the mix says
which versions it was made from.
"""

import argparse
import ast
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path

HERE = Path(__file__).resolve().parent


@dataclass(frozen=True)
class Inputs:
    timeline: str  # sha256 of the file as it was read
    sounds: str | None  # the same, None when there was no file
    copies: tuple[Path, Path]


def arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Rebuilds the sound of the film.")
    parser.add_argument("--fresh", action="store_true", help="perform the music again even if it is cached")
    parser.add_argument("--fixture-sounds", action="store_true", help="use audio/build/sounds.fixture.json")
    return parser.parse_args()


def freeze(fixture: bool) -> Inputs:
    """Copies both inputs and points FILM_TIMELINE and FILM_SOUNDS at the copies."""
    folder = HERE / "build"
    folder.mkdir(parents=True, exist_ok=True)
    copies = folder / "frozen-timeline.json", folder / "frozen-sounds.json"
    timeline = Path(os.environ.get("FILM_TIMELINE", HERE.parent / "src" / "timeline.json")).read_bytes()
    copies[0].write_bytes(timeline)
    os.environ["FILM_TIMELINE"] = str(copies[0])
    source = Path(os.environ.pop("FILM_SOUNDS", folder / "sounds.json"))
    if fixture:
        source = folder / "sounds.fixture.json"
        subprocess.run([sys.executable, str(HERE / "effects.py"), "--fixture"], check=True)  # it follows the timeline
    sounds = source.read_bytes() if source.exists() else None
    if sounds is None:
        print(f"WARNING: {source} does not exist, so there are NO EFFECTS. Run `node scripts/sounds.ts` first.", flush=True)
    copies[1].write_bytes(sounds or b"[]")
    os.environ["FILM_SOUNDS"] = str(copies[1])
    return Inputs(hashlib.sha256(timeline).hexdigest(), sounds and hashlib.sha256(sounds).hexdigest(), copies)


# `common` reads both files when it is imported. Workers import this module too, and inherit the variables.
if __name__ == "__main__":
    OPTIONS = arguments()
    ENVIRONMENT = dict(os.environ)
    INPUTS = freeze(OPTIONS.fixture_sounds)

import numpy as np
import soundfile
from scipy.ndimage import minimum_filter1d, uniform_filter1d
from scipy.signal import resample_poly

from common import AUDIO, BUILD, FPS, FRAMES, LENGTH, MIX, MUSIC_STEMS, SOUNDS, SPF, SR, STEMS, TIMELINE, Array, Score, cue
from common import db, highpass, integrated, loudness_curve, shelf, to_db, true_peak

FULL = 1 << 23
TARGET_LUFS = -16.0
CEILING_DBTP = -1.7
LOW_CUT = 28.0

RIDE_WINDOW, RIDE_RATIO, RIDE_MAX = 12.0, 1.15, 2.0  # seconds, ratio, dB
GLUE_WINDOW, GLUE_THRESHOLD, GLUE_RATIO, GLUE_KNEE, GLUE_MAX = 0.6, -14.5, 1.6, 6.0, 2.0  # seconds, LUFS, ratio, dB, dB
LIMIT_HALF_WINDOW, LIMIT_MAX = 0.015, 4.0  # seconds, dB

HAMMERS = {"piano": -4.0, "texture": -5.5}  # dBFS, for music at TARGET_LUFS

DIPS = {"join": 1.5, "refresh": 1.5, "request": 1.5, "success": 2.0, "allow": 2.5, "deny": 2.5, "brand": 3.5}  # dB
DIP_DOWN, DIP_HOLD, DIP_HOLD_BRAND, DIP_UP = 0.120, 0.250, 1.5, 0.700  # seconds
CREST, CREST_WINDOW = 4.1, 3.0  # LU over the whole film that three seconds may reach, seconds
HUSH, HUSH_FROM = 3.0, 3.0  # dB, seconds before the page reloads
FADE_IN, FADE_OUT, SILENT_FRAMES = 0.020, 1.2, 2  # seconds, seconds, film frames

# Levels relative to 250 Hz-2 kHz between which the tone is left alone, and the shelf that corrects the rest.
SHELVES = ((60, 250, -3.0, 5.0, 160.0, False), (4000, 10000, -26.0, -11.0, 5000.0, True))
SHELF_MAX = 2.0

HOP = 0.05  # seconds between the points at which slow gains are decided


START = time.perf_counter()


def say(text: str) -> None:
    print(f"[{time.perf_counter() - START:6.1f} s] {text}", flush=True)


# --- the performance -----------------------------------------------------------------------------------


def performers(name: str, found: dict[str, bytes]) -> dict[str, bytes]:
    """The source of a module and of every module of this folder that it imports, directly or not."""
    path = AUDIO / f"{name}.py"
    if name in found or not path.exists():
        return found
    found[name] = path.read_bytes()
    for node in ast.walk(ast.parse(found[name])):
        if isinstance(node, ast.Import):
            for alias in node.names:
                performers(alias.name, found)
        elif isinstance(node, ast.ImportFrom):
            performers(node.module or "", found)
    return found


def cache_key(score: Score) -> str:
    sources = performers("perform", {})
    digest = hashlib.sha256(repr((TIMELINE["frames"], TIMELINE["chapters"], TIMELINE["beats"], score)).encode())
    # The cues normally reach the music through the score alone.
    if any(b"cue(" in source or b"SOUNDS" in source for name, source in sources.items() if name != "common"):
        digest.update(repr(SOUNDS).encode())
    for name in sorted(sources):
        digest.update(name.encode() + sources[name])
    digest.update((AUDIO / "samples.json").read_bytes())
    return digest.hexdigest()[:16]


def raw_music(score: Score, fresh: bool) -> dict[str, Array]:
    """The unnormalised music stems, performed or taken from the cache."""
    key = cache_key(score)
    files = {stem: BUILD / f"music-{key}-{stem}.npy" for stem in MUSIC_STEMS}
    if not fresh and all(f.exists() for f in files.values()):
        say(f"music {key} is cached")
        return {stem: np.load(f) for stem, f in files.items()}
    from perform import perform

    stems = {stem: bus.astype(np.float32, copy=False) for stem, bus in perform(score).items()}
    for stem, bus in stems.items():
        if stem not in files or bus.shape != (LENGTH, 2):
            raise ValueError(f"perform() returned {stem} with shape {bus.shape}")
        if not np.isfinite(bus).all():
            raise ValueError(f"{stem} contains NaN or infinity")
    for old in BUILD.glob("music-*.npy"):
        old.unlink()
    for stem, file in files.items():
        partial = file.with_name(f"partial-{file.name}")
        np.save(partial, stems[stem])
        os.replace(partial, file)
    return stems


# --- gain curves ---------------------------------------------------------------------------------------


def total(buses: list[Array]) -> Array:
    out = buses[0].copy()
    for bus in buses[1:]:
        out += bus
    return out


def smoothed_level(x: Array, window: float) -> Array:
    """LUFS every HOP seconds, seen through a centred Hann window. Centred, so a gain made of it cannot pump."""
    _, blocks = loudness_curve(x, HOP, HOP)
    n = round(window / HOP) // 2
    weights = np.hanning(2 * n + 3)[1:-1]
    power = np.convolve(np.pad(10 ** (blocks / 10), n, mode="reflect"), weights / weights.sum(), "valid")
    return 10 * np.log10(np.maximum(power, 1e-12))


def spread(decibels: Array) -> Array:
    """A gain in dB at every HOP as a linear gain for every sample."""
    centres = (np.arange(len(decibels)) + 0.5) * HOP * SR
    gain = np.interp(np.arange(LENGTH), centres, decibels)
    return (10 ** (gain / 20)).astype(np.float32)


def ride(music: Array, loudness: float) -> Array:
    """Leans against the loudness of the last and next seconds, softly bounded, so a quiet scene stays quiet."""
    wanted = (loudness - smoothed_level(music, RIDE_WINDOW)) * (1 - 1 / RIDE_RATIO)
    return RIDE_MAX * np.tanh(wanted / RIDE_MAX)


def glue(mix: Array) -> Array:
    """Slow soft-knee compression in dB, never more than GLUE_MAX."""
    over = smoothed_level(mix, GLUE_WINDOW) - GLUE_THRESHOLD
    knee = np.clip(over + GLUE_KNEE / 2, 0, GLUE_KNEE)
    above = knee**2 / (2 * GLUE_KNEE) + np.maximum(over - GLUE_KNEE / 2, 0)
    return -GLUE_MAX * np.tanh(above * (1 - 1 / GLUE_RATIO) / GLUE_MAX)


def dips(events: list[dict]) -> Array:
    """Room for the sounds that carry meaning. The dip is complete when the event starts; dips never add up."""
    depth = np.zeros(LENGTH, np.float32)
    down, up = round(DIP_DOWN * SR), round(DIP_UP * SR)
    for event in events:
        if event["kind"] not in DIPS:
            continue
        hold = round((DIP_HOLD_BRAND if event["kind"] == "brand" else DIP_HOLD) * SR)
        shape = np.concatenate([
            0.5 - 0.5 * np.cos(np.pi * np.arange(down) / down), np.ones(hold), 0.5 + 0.5 * np.cos(np.pi * np.arange(up) / up),
        ]) * DIPS[event["kind"]]
        start = round(event["at"] * SPF) - down
        a, b = max(start, 0), min(start + len(shape), LENGTH)
        if a < b:
            depth[a:b] = np.maximum(depth[a:b], shape[a - start : b - start])
    # The breath before the proof belongs to the picture's cue, wherever the bar lines fall.
    refresh = cue("refresh", "bld.refresh", 0.35) / FPS
    span = slice(round((refresh - HUSH_FROM) * SR), round((refresh + 0.8) * SR))
    t = np.arange(span.start, span.stop) / SR - refresh
    depth[span] += HUSH * np.interp(t, (-HUSH_FROM, -1.1, 0, 0.8), (0, 1, 1, 0)).astype(np.float32)
    return 10 ** (depth / -20)


def fade_ends(gain: Array) -> None:
    """In place: a short fade in, and a fade out that ends in digital silence before the last frames."""
    n = round(FADE_IN * SR)
    gain[:n] *= np.sin(np.linspace(0, np.pi / 2, n, endpoint=False)) ** 2
    end = LENGTH - SILENT_FRAMES * SPF
    n = min(round(FADE_OUT * SR), LENGTH) - SILENT_FRAMES * SPF
    gain[end - n : end] *= np.cos(np.linspace(0, np.pi / 2, n)) ** 2
    gain[end:] = 0


def peak_curve(x: Array) -> Array:
    """The larger true peak of the two channels at every sample."""
    top = np.zeros(LENGTH, np.float32)
    for channel in range(2):
        fine = np.abs(resample_poly(x[:, channel], 4, 1)).reshape(-1, 4).max(axis=1)
        np.maximum(top, fine, out=top)
    return top


def limiter(peaks: Array, ceiling: float = CEILING_DBTP) -> Array:
    """Look-ahead gain that keeps `peaks` under the ceiling. Two box filters smooth the held minimum without reaching past it."""
    need = np.minimum(db(ceiling) / np.maximum(peaks, 1e-9), 1.0)
    half = round(LIMIT_HALF_WINDOW * SR)
    held = minimum_filter1d(need, 2 * half + 1, mode="nearest")
    if held.min() >= 1:
        return held.astype(np.float32)
    smooth = uniform_filter1d(held.astype(np.float64), half + 1 - half % 2, mode="nearest")
    return np.minimum(uniform_filter1d(smooth, half + 1 - half % 2, mode="nearest"), 1).astype(np.float32)


# --- tone ----------------------------------------------------------------------------------------------


def band_level(power: Array, hz: Array, lo: float, hi: float) -> float:
    return 10 * np.log10(max(power[(hz >= lo) & (hz < hi)].sum(), 1e-20))


def warmth(music: Array) -> list[tuple[float, float, bool]]:
    """(corner, dB, high) of the shelves the average spectrum asks for: half of what is out of range, within SHELF_MAX."""
    size = 1 << 14
    mono = music.mean(axis=1)[: LENGTH // size * size].reshape(-1, size)
    power = np.zeros(size // 2 + 1)
    for part in np.array_split(mono, max(1, len(mono) // 128)):
        power += (np.abs(np.fft.rfft(part * np.hanning(size), axis=1)) ** 2).sum(axis=0)
    hz = np.arange(len(power)) * SR / size
    middle = band_level(power, hz, 250, 2000)
    wanted = []
    for lo, hi, least, most, corner, high in SHELVES:
        level = band_level(power, hz, lo, hi) - middle
        gain = float(np.clip((np.clip(level, least, most) - level) / 2, -SHELF_MAX, SHELF_MAX))
        say(f"tone {lo}-{hi} Hz: {level:+.1f} dB against 250-2000 Hz, wanted {least:+.0f} to {most:+.0f}, shelf {gain:+.1f} dB")
        if abs(gain) >= 0.25:
            wanted.append((corner, gain, high))
    return wanted


# --- master and files ----------------------------------------------------------------------------------


def master(stems: dict[str, Array], score: Score, events: list[dict]) -> Array:
    """Finishes every stem in place and returns the effects. They are set against the music, so music is levelled first."""
    import effects as sounds

    for stem in stems:
        stems[stem] = highpass(stems[stem], LOW_CUT)
    music = total(list(stems.values()))
    for corner, gain, high in warmth(music):
        for stem in stems:
            stems[stem] = shelf(stems[stem], corner, gain, high)
        music = shelf(music, corner, gain, high)

    loudness = integrated(music)
    if not np.isfinite(loudness):
        raise ValueError("the music is silent")
    riding = ride(music, loudness)
    gain = spread(riding + TARGET_LUFS - loudness) * dips(events)
    fade_ends(gain)
    say(f"music {loudness:.2f} LUFS before the master, riding {riding.min():+.1f} to {riding.max():+.1f} dB, {sum(e['kind'] in DIPS for e in events)} dips")
    del music
    for name, stem in stems.items():
        stem *= gain[:, None]
        if name in HAMMERS:
            # A hammer blow is rounded on its own instrument, so that it does not pull the whole mix down with it.
            rounded = limiter(peak_curve(stem), HAMMERS[name])
            stem *= rounded[:, None]
            say(f"{name}: peaks rounded by up to {-to_db(rounded.min()):.1f} dB on {np.mean(rounded < 0.999) * 100:.2f} % of samples")
    music = total(list(stems.values()))
    effects = sounds.render(score, music)
    say(f"{len(events)} effects rendered")
    gain[:] = 1
    fade_ends(gain)
    effects *= gain[:, None]
    del gain
    music += effects
    mix = music

    squeeze = glue(mix)
    gain = spread(squeeze)
    mix *= gain[:, None]
    crest = np.minimum(integrated(mix) + CREST - smoothed_level(mix, CREST_WINDOW), 0)
    if crest.min() < 0:
        # The slow hand on the fader where many bars of the peak fit: it leans back over seconds, never on a beat.
        half = round(CREST_WINDOW / HOP / 2)
        crest = uniform_filter1d(minimum_filter1d(crest, 2 * half + 1), 2 * half + 1)
        mix *= spread(crest)[:, None]
        gain *= spread(crest)
        say(f"the loudest passage held back by up to {-crest.min():.2f} dB")
    peaks = peak_curve(mix)
    trim = TARGET_LUFS - integrated(mix)
    # The limiter lowers the loudness a little, which the second round makes up for.
    for _ in range(2):
        excess = to_db(peaks.max()) + trim - CEILING_DBTP - LIMIT_MAX
        if excess > 0:
            say(f"WARNING: limiting would exceed {LIMIT_MAX} dB, the master is {excess:.2f} dB quieter instead")
            trim -= excess
        limit = limiter(peaks * db(trim))
        final = limit * db(trim)
        reached = integrated(mix * final[:, None])
        if excess > 0 or abs(reached - TARGET_LUFS) < 0.02:
            break
        trim += TARGET_LUFS - reached
    say(f"glue up to {-squeeze.min():.2f} dB, limiter up to {-to_db(limit.min()):.2f} dB on {np.mean(limit < 0.999) * 100:.2f} % of samples, {reached:.2f} LUFS")
    del mix, music, peaks, limit
    gain *= final
    for bus in (*stems.values(), effects):
        bus *= gain[:, None]
    return effects


def write_files(stems: dict[str, Array], effects: Array, inputs: Inputs) -> None:
    """All files get temporary names first. The sidecar goes before the first of them changes and returns after
    the last, so a set without one is unfinished."""
    sidecar = MIX.with_suffix(".json")
    STEMS.mkdir(parents=True, exist_ok=True)
    MIX.parent.mkdir(parents=True, exist_ok=True)
    renames: list[tuple[Path, Path]] = []

    def quantised(x: Array) -> Array:
        return np.clip(np.rint(x * FULL), -FULL, FULL - 1).astype(np.int32)

    def write(target: Path, samples: Array) -> None:
        partial = target.with_name(f"{target.stem}.partial")
        # The library takes the upper 24 of 32 bits.
        soundfile.write(partial, samples << 8, SR, format="WAV", subtype="PCM_24")
        renames.append((partial, target))

    mix = np.zeros((LENGTH, 2), np.int32)
    for stem in list(stems):
        samples = quantised(stems.pop(stem))
        mix += samples
        write(STEMS / f"{stem}.wav", samples)
    write(STEMS / "music.wav", mix)
    samples = quantised(effects)
    write(STEMS / "effects.wav", samples)
    mix += samples
    write(MIX, mix)
    sidecar.unlink(missing_ok=True)
    for partial, target in renames:
        os.replace(partial, target)
    partial = sidecar.with_name("mix.json.partial")
    partial.write_text(json.dumps({"frames": FRAMES, "timeline": inputs.timeline, "sounds": inputs.sounds}, indent=1) + "\n", "utf8")
    os.replace(partial, sidecar)
    peak = true_peak(mix.astype(np.float32) / FULL)
    say(f"{len(renames)} files of {LENGTH} samples ({FRAMES} frames, {FRAMES / FPS:.2f} s), true peak {peak:.2f} dBTP")


def tidy(inputs: Inputs) -> None:
    """Leaves the current music, the current analysis of the recordings and what others wrote."""
    changed = max((AUDIO / name).stat().st_mtime for name in ("sampler.py", "samples.json"))
    old = [f for f in BUILD.glob("takes-*") if f.suffix != ".json" or f.stat().st_mtime < changed]
    for file in (*inputs.copies, *old, *BUILD.glob("partial-*")):
        file.unlink(missing_ok=True)
    shutil.rmtree(BUILD / "tmp", ignore_errors=True)


def build(fresh: bool, inputs: Inputs) -> None:
    import effects
    import fetch_samples
    import score as writing

    fetch_samples.main()
    score = writing.compose()
    writing.write_files(score)
    say(f"score: {len(score.notes)} notes, {len(score.chords)} chords")
    stems = raw_music(score, fresh)
    say("music performed")
    write_files(stems, master(stems, score, effects.scheduled()), inputs)


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        build(OPTIONS.fresh, INPUTS)
    finally:
        tidy(INPUTS)
    # A process of its own, with the variables as they were: it measures against the film of now, not the copies.
    fixture = ["--fixture-sounds"] if OPTIONS.fixture_sounds else []
    return subprocess.run([sys.executable, str(AUDIO / "analyse.py"), *fixture], env=ENVIRONMENT).returncode


if __name__ == "__main__":
    sys.exit(main())
