"""Measures the written files against the limits of the film and prints a report. Exits with 1 when a limit is broken.

    python audio/analyse.py [--spectrogram] [--fixture-sounds]
"""

import argparse
import hashlib
import json
import os
import struct
import sys
import time
import zlib
from collections import Counter, defaultdict
from pathlib import Path

# `common` reads the list of sounds when it is imported.
if __name__ == "__main__" and "--fixture-sounds" in sys.argv:
    os.environ["FILM_SOUNDS"] = str(Path(__file__).resolve().parent / "build" / "sounds.fixture.json")

import numpy as np
import scipy.fft
import soundfile
from scipy.ndimage import maximum_filter1d, uniform_filter1d
from scipy.signal import butter, fftconvolve, resample_poly, sosfilt

from common import BEATS, BUILD, CHAPTERS, FPS, FRAMES, HELD, LENGTH, MIX, MUSIC_STEMS, SOUNDS, SOUNDS_FILE, SPF, SR, STEMS, TIMELINE_FILE
from common import Array, Note, Score, cue, highpass, integrated, loudness_curve, lowpass, name_of, true_peak

FULL = 1 << 23
RING = 20  # frames that a struck note is heard after its written end
AUDIBLE = ("click", "toggle", "request", "allow", "deny", "connect", "auth", "success", "edit", "refresh", "join", "brand")
SHORT = ("key", "tick")  # contacts of 10 to 20 ms: 120 ms would mostly measure the music
LATE = ("edit", "refresh")  # begin with a light touch, the note that carries them follows
SHARP = (*SHORT, *(k for k in AUDIBLE if k != "join"), "send", "error")  # kinds that start at once
KEPT = ("join", "brand", "refresh", "success", "allow", "deny", "request", "connect", "auth", "error")  # never dropped
STORY = (("join", "intro.mark"), ("brand", "intro.mark"), ("success", "bld.run"), ("refresh", "bld.refresh"), ("brand", "end.line"))
QUIET = ("cl.code", "cl.scope", "dec.deny", "bld.filter")
END = 1.5  # seconds at the end where falling levels are intended
JUMP = 12.0  # LU; a piano note struck over the decay of the last one gives 10 to 11.5
SIXTEENTHS = 16  # per bar

problems: list[str] = []
warnings: list[str] = []


def check(ok: bool, text: str) -> None:
    if not ok:
        problems.append(text)


def title(text: str) -> None:
    print(f"\n{text}")


def clock(seconds: float) -> str:
    return f"{int(seconds) // 60}:{seconds % 60:04.1f}"


def runs(mask: Array) -> list[tuple[int, int]]:
    """[start, end) of every stretch of True."""
    edges = np.flatnonzero(np.diff(np.concatenate([[0], mask.astype(np.int8), [0]])))
    return list(zip(edges[::2].tolist(), edges[1::2].tolist()))


def power_db(power: Array | float) -> Array | float:
    return 10 * np.log10(np.maximum(power, 1e-15))


def to_float(x: Array) -> Array:
    return x.astype(np.float32) / np.float32(FULL)


# --- files ---------------------------------------------------------------------------------------------


def read_files() -> dict[str, Array] | None:
    """The samples as 24-bit integers, or None when the set cannot be measured."""
    title("FILES")
    out: dict[str, Array] = {}
    for name, path in {**{s: STEMS / f"{s}.wav" for s in (*MUSIC_STEMS, "music", "effects")}, "mix": MIX}.items():
        if not path.exists():
            check(False, f"{path} is missing")
            continue
        info = soundfile.info(path)
        found = (info.samplerate, info.channels, info.subtype, info.frames)
        check(found == (SR, 2, "PCM_24", LENGTH), f"{name} is {found}, expected {(SR, 2, 'PCM_24', LENGTH)}")
        if found[1] == 2 and found[3] == LENGTH:
            out[name] = soundfile.read(path, dtype="int32")[0] >> 8
    if len(out) < len(MUSIC_STEMS) + 3:
        return None
    parts = sum(out[s] for s in MUSIC_STEMS)
    for name, wanted in (("music", parts), ("mix", out["music"] + out["effects"])):
        error = int(np.abs(out[name] - wanted).max())
        check(error <= 4, f"{name} differs from the sum of its stems by {error} LSB")
        print(f"  {name:5s} = sum of its stems within {error} LSB")
    print(f"  {len(out)} files, {SR} Hz stereo PCM_24, {LENGTH} samples, {FRAMES} frames, {clock(LENGTH / SR)}")
    return out


def sidecar() -> None:
    """Whether the mix was made from the timeline and the sounds that are there now."""
    path = MIX.with_suffix(".json")
    if not path.exists():
        check(False, f"{path} is missing: the build did not finish")
        return
    found = json.loads(path.read_text("utf8"))
    present = {"frames": FRAMES}
    for name, file in (("timeline", TIMELINE_FILE), ("sounds", SOUNDS_FILE)):
        present[name] = hashlib.sha256(file.read_bytes()).hexdigest() if file.exists() else None
    stale = [name for name, value in present.items() if value is None or found.get(name) != value]
    check(not stale, f"the mix is stale: other {', '.join(stale)} than now ({TIMELINE_FILE.name}, {SOUNDS_FILE.name})")
    print(f"  made from the present timeline and sounds: {'NO, ' + ', '.join(stale) if stale else 'yes'}")


# --- loudness ------------------------------------------------------------------------------------------


class Loudness:
    """Momentary (0.4 s) and short-term (3 s) curves of one file every 0.1 s, in full windows only."""

    def __init__(self, x: Array) -> None:
        _, blocks = loudness_curve(x, 0.1, 0.1)
        self.power = 10 ** (blocks / 10)
        self.at_short, self.short = self.window(3.0)
        self.at_moment, self.moment = self.window(0.4)

    def window(self, seconds: float) -> tuple[Array, Array]:
        n = min(round(seconds * 10), len(self.power))
        mean = np.convolve(self.power, np.ones(n) / n, "valid")
        return (np.arange(len(mean)) + n / 2) / 10, power_db(mean)

    def short_in(self, a: float, b: float) -> Array:
        """Short-term values whose window centre lies between two frames."""
        inside = (self.at_short >= a / FPS) & (self.at_short < b / FPS)
        return self.short[inside] if inside.any() else self.short[[np.argmin(np.abs(self.at_short - (a + b) / 2 / FPS))]]

    def mean(self, a: float, b: float) -> float:
        """Loudness of the whole stretch between two frames."""
        first, last = round(a / FPS * 10), round(b / FPS * 10)
        return float(power_db(self.power[first : max(last, first + 1)].mean()))


def loudness_range(short: Array) -> float:
    """LRA of EBU Tech 3342."""
    heard = short[short > -70]
    if not len(heard):
        return 0.0
    heard = heard[heard > power_db(np.mean(10 ** (heard / 10))) - 20]
    low, high = np.percentile(heard, (10, 95))
    return float(high - low)


def loudness(mix: Array, music: Array) -> None:
    whole, peak = integrated(mix), true_peak(mix)
    curve, tune = Loudness(mix), Loudness(music)
    lra = loudness_range(curve.short)
    title("LOUDNESS")
    print(f"  {whole:.2f} LUFS integrated, {peak:.2f} dBTP, loudness range {lra:.1f} LU, loudest short-term {curve.short.max():.1f}, momentary {curve.moment.max():.1f} LUFS")
    check(abs(whole + 16) <= 1, f"integrated loudness is {whole:.2f} LUFS")
    check(peak <= -1.5, f"true peak is {peak:.2f} dBTP")
    check(3 <= lra <= 14, f"loudness range is {lra:.1f} LU")
    flat = [r for c in range(2) for r in runs(np.abs(mix[:, c]) >= 0.999) if r[1] - r[0] >= 3]
    check(not flat, f"{len(flat)} clipped runs, first at {clock(flat[0][0] / SR) if flat else ''}")

    print("\n  short-term (3 s), LUFS           min   median      max    whole   music")
    for chapter in CHAPTERS.values():
        rows = [(chapter["id"], chapter["from"], chapter["to"], "")]
        rows += [(b["id"], b["from"], b["to"], "  ") for b in BEATS.values() if b["chapter"] == chapter["id"]]
        for name, a, b, indent in rows:
            part = curve.short_in(a, b)
            print(f"  {indent + name:16s} {clock(a / FPS):>7s}  {part.min():7.1f}  {np.median(part):7.1f}  {part.max():7.1f}  {curve.mean(a, b):7.1f} {tune.mean(a, b):7.1f}")

    seconds = LENGTH / SR
    holes = [r for r in runs((curve.short < -36) & (curve.at_short < seconds - END))]
    check(not holes, "short-term loudness falls under -36 LUFS at " + ", ".join(clock(curve.at_short[a]) for a, _ in holes))
    silence(mix, music, tune)

    inside = tune.moment[: int((seconds - END) * 10)]
    jumps = [(float(np.abs(inside[lag:] - inside[:-lag]).max()), int(np.abs(inside[lag:] - inside[:-lag]).argmax()), lag) for lag in range(1, 11)]
    size, where, lag = max(jumps)
    check(size <= JUMP, f"the music jumps by {size:.1f} LU within {lag / 10:.1f} s at {clock(tune.at_moment[where])}")
    print(f"  largest change of the music within 1 s: {size:.1f} LU at {clock(tune.at_moment[where])}")
    shape(curve)


def silence(mix: Array, music: Array, tune: Loudness) -> None:
    """The film is never empty, and its music lasts to the end."""
    step, seconds = SR // 20, LENGTH / SR
    last = []
    for name, x in (("mix", mix), ("music", music)):
        level = power_db((x[: LENGTH // step * step] ** 2).reshape(-1, step * 2).mean(axis=1))
        empty = [r for r in runs(level[: int((seconds - END) * 20)] < -50) if r[1] - r[0] > 30]
        check(not empty, f"silence in the {name} at " + ", ".join(f"{clock(a / 20)} for {(b - a) / 20:.2f} s" for a, b in empty))
        tail = x[-12 * SR :]
        last.append(" ".join(f"{v:6.1f}" for v in power_db((tail[len(tail) % SR :] ** 2).reshape(-1, SR * 2).mean(axis=1))))
    print(f"\n  last 12 s, dBFS RMS of each second\n    mix    {last[0]}\n    music  {last[1]}")
    # Only windows that lie as a whole in the ten seconds.
    inside = (tune.at_moment >= seconds - END - 9.8) & (tune.at_moment <= seconds - END - 0.2)
    if inside.any():
        low = float(tune.moment[inside].min())
        check(low >= -36, f"the music falls to {low:.1f} LUFS momentary before the end")
        print(f"  music in the 10 s before the last {END} s: at least {low:.1f} LUFS momentary")


def shape(curve: Loudness) -> None:
    """The quiet moments, the climb to the passing tests and the opening of the film at the refresh."""

    def usual(a: float, b: float) -> float:
        return float(np.median(curve.short_in(a, b)))

    def short_at(frame: float) -> float:
        return float(curve.short[np.argmin(np.abs(curve.at_short - frame / FPS))])

    film = usual(0, FRAMES)
    build = CHAPTERS["build"]
    refresh = cue("refresh", "bld.refresh", 0.4)
    quiet = [(name, usual(BEATS[name]["from"], BEATS[name]["to"]), "the film", film, 2.5) for name in QUIET]
    decide = CHAPTERS[BEATS["dec.deny"]["chapter"]]
    quiet.append(("dec.deny", quiet[QUIET.index("dec.deny")][1], decide["id"], usual(decide["from"], decide["to"]), 3.0))
    quiet.append(("before the refresh", curve.mean(refresh - FPS, refresh), "build", usual(build["from"], build["to"]), 3.0))
    for name, value, place, level, least in quiet:
        check(level - value >= least, f"{name} is only {level - value:.1f} LU below the median of {place}, limit {least}")
        print(f"  quiet: {name:18s} {value:6.1f} LUFS, {level - value:4.1f} LU below the median of {place}")

    first, passed = BEATS["bld.tests"]["from"] + 1.5 * FPS, cue("success", "bld.run", 0.7, last=True)
    rise = short_at(passed) - short_at(first)
    check(rise >= 2, f"from bld.tests to the success in bld.run the level rises by only {rise:.1f} LU")
    print(f"  climb: {short_at(first):.1f} at the start of bld.tests to {short_at(passed):.1f} at the success, {rise:+.1f} LU")

    after = next(c for c in CHAPTERS.values() if c["from"] == build["to"])
    a, b = refresh / FPS, after["from"] / FPS + 6
    times, tens = curve.window(10.0)
    peak = float(times[tens.argmax()]) - 5
    # Half of the 0.1 s between two measurements.
    check(a - 0.05 <= peak and peak + 10 <= b + 0.05, f"the loudest 10 s begin at {clock(peak)}, not between {clock(a)} and {clock(b - 10)}")
    top = float(curve.short.max())
    check(top <= -11.5, f"the film reaches {top:.1f} LUFS short-term")
    print(f"  peak:  loudest 10 s {clock(peak)} to {clock(peak + 10)}, {tens.max():.1f} LUFS; wanted between {clock(a)} and {clock(b)}")


# --- defects -------------------------------------------------------------------------------------------


def clicks(music: Array, stems: dict[str, Array]) -> None:
    """A click stands out of the curvature on both sides of it; the attack of a note only out of what came before."""
    title("CLICKS AND DROPOUTS")
    found: dict[int, float] = {}
    top = 0.0
    around, gap = 96, 4
    for channel in range(2):
        bend = np.zeros(LENGTH, np.float32)
        bend[1:-1] = np.abs(np.diff(music[:, channel], 2))
        local = uniform_filter1d(bend * bend, around, mode="nearest")
        np.sqrt(np.maximum(local, 1e-16), out=local)
        shift = around // 2 + gap
        level = np.full(LENGTH, np.inf, np.float32)
        level[shift:-shift] = np.maximum(local[: -2 * shift], local[2 * shift :])
        ratio = np.where(bend > 0.001, bend / level, 0)
        top = max(top, float(ratio.max()))
        for i in np.flatnonzero(ratio > 14):
            key = int(i) // (SR // 100)
            found[key] = max(found.get(key, 0), float(ratio[i]))
    check(not found, f"{len(found)} clicks in the music, first at {clock(min(found) / 100) if found else ''}")
    print(f"  music: {len(found)} clicks (curvature more than 14 times its surroundings; largest {top:.1f})")
    for key in sorted(found, key=found.get, reverse=True)[:8]:
        a = key * (SR // 100)
        by = max(stems, key=lambda s: np.abs(np.diff(stems[s][max(a - 2, 0) : a + SR // 100 + 2], 2, axis=0)).max())
        print(f"    {clock(key / 100)}  frame {key / 100 * FPS:.0f}  {found[key]:.0f} times, mostly from {by}")
    last = LENGTH - round(END * SR)
    empty = [(a, b) for a, b in runs(~music.any(axis=1)) if b - a > 0.05 * SR and a < last]
    check(not empty, "digital silence in the music at " + ", ".join(clock(a / SR) for a, _ in empty[:8]))
    print(f"  digital silence over 50 ms inside: {len(empty)}")


def stereo(mix: Array) -> None:
    title("STEREO")
    step = SR // 2
    blocks = mix[: LENGTH // step * step].reshape(-1, step, 2)
    left, right = (np.einsum("ij,ij->i", blocks[..., c], blocks[..., c]).astype(np.float64) for c in range(2))
    cross = np.einsum("ij,ij->i", blocks[..., 0], blocks[..., 1]).astype(np.float64)
    ten = np.ones(min(20, len(cross)))
    l, r, c = (np.convolve(v, ten, "valid") for v in (left, right, cross))
    heard = power_db((l + r) / (2 * step * len(ten))) > -60
    match = np.where(heard, c / np.sqrt(np.maximum(l * r, 1e-20)), 1)
    lean = np.where(heard, power_db(l) - power_db(r), 0)
    whole = float(power_db(left.sum()) - power_db(right.sum()))
    worst = int(match.argmin())
    check(match.min() > 0.2, f"left and right correlate by only {match.min():.2f} over 10 s at {clock(worst / 2)}")
    check(abs(whole) <= 1.5, f"the mix leans by {whole:+.1f} dB to the left")
    print(f"  correlation over 10 s: lowest {match.min():.2f} at {clock(worst / 2)}, median {np.median(match):.2f}")
    print(f"  left minus right {whole:+.2f} dB, within 10 s {lean.min():+.1f} to {lean.max():+.1f} dB")


# --- effects -------------------------------------------------------------------------------------------


def third_octaves(lo: float, hi: float) -> Array:
    """Band edges, one row per band."""
    centres = 1000 * 2 ** (np.arange(-20, 14) / 3)
    centres = centres[(centres >= lo) & (centres <= hi)]
    return np.stack([centres * 2 ** (-1 / 6), centres * 2 ** (1 / 6)], axis=1)


ONSET_BANDS = [butter(2, edges, "band", fs=SR, output="sos") for edges in ((150, 800), (800, 3000), (3000, 10000))]


def onset(effects: Array, frame: float) -> float:
    """Largest rise in dB of any of three bands within 3 frames of an event, over the quietest 10 ms of the 50 ms before."""
    block, lead = SR // 200, 12  # 5 ms, frames before the event
    start = round((frame - lead) * SPF)
    a, b = max(start, 0), min(start + (lead + 5) * SPF, LENGTH)
    part = np.zeros((lead + 5) * SPF)
    part[a - start : b - start] = effects[a:b].mean(axis=1)
    best = -np.inf
    for band in ONSET_BANDS:
        energy = (sosfilt(band, part)[: len(part) // block * block].reshape(-1, block) ** 2).mean(axis=1)
        pairs = power_db((energy[1:] + energy[:-1]) / 2 + 1e-10)
        for i in range((lead - 3) * SPF // block, (lead + 3) * SPF // block):
            best = max(best, float(pairs[i] - pairs[i - 10 : i - 1].min()))
    return best


def cues(effects: Array, events: list[dict], dropped: list[dict]) -> None:
    """Every sound the picture asks for is either played, at its frame, or left out for a stated reason."""
    title("CUES")
    check(bool(SOUNDS), f"there are no effects: {SOUNDS_FILE} is empty or missing")
    asked = Counter((e["at"], e["kind"]) for e in SOUNDS)
    played = Counter((e["at"], e["kind"]) for e in events)
    left = Counter((e["at"], e["kind"]) for e in dropped)

    def listed(found: Counter) -> str:
        return ", ".join(f"{kind} at {at}" for at, kind in sorted(found)[:8]) + (" ..." if len(found) > 8 else "")

    lost, extra = asked - played - left, (played + left) - asked
    check(not lost, f"{lost.total()} cues are neither scheduled nor reported as dropped: {listed(lost)}")
    check(not extra, f"{extra.total()} scheduled or dropped effects are not in the cue file: {listed(extra)}")
    # A cue that is listed twice sounds once.
    needed = Counter({key: n for key, n in left.items() if key[1] in KEPT and key not in played})
    check(not needed, f"dropped although it must sound: {listed(needed)}")
    for kind, beat in STORY:
        there = [e["at"] for e in events if e["kind"] == kind and BEATS[beat]["from"] <= e["at"] < BEATS[beat]["to"]]
        check(bool(there), f"no {kind} in {beat}")
        print(f"  {kind:8s} in {beat:12s} {', '.join(map(str, there)) or 'MISSING'}")

    silent, late = Counter(), Counter()
    for e in events:
        start = round(e["at"] * SPF)
        part = effects[max(start - 3 * SPF, 0) : start + round(0.15 * SR)]
        if power_db(float((part**2).mean())) < -75:
            silent[(e["at"], e["kind"])] += 1
        elif e["kind"] in SHARP and onset(effects, e["at"]) < 5:
            late[(e["at"], e["kind"])] += 1
    check(not silent, f"{silent.total()} effects are silent: {listed(silent)}")
    check(not late, f"{late.total()} effects do not start within 3 frames of their cue: {listed(late)}")
    print(f"  {asked.total()} asked for, {played.total()} played, {left.total()} dropped, {silent.total()} silent, {late.total()} not on their frame")
    for (kind, why), n in Counter((e["kind"], e["why"]) for e in dropped).most_common():
        print(f"    dropped {n:3d} {kind:8s} {why}")


def spectrum_of(x: Array, start: int, window: Array, size: int) -> Array:
    part = np.zeros((len(window), 2), np.float32)
    a, b = max(start, 0), min(start + len(window), LENGTH)
    part[a - start : b - start] = x[a:b]
    return (np.abs(np.fft.rfft(part * window[:, None], size, axis=0)) ** 2).sum(axis=1)


def effects_heard(effects: Array, music: Array, events: list[dict]) -> None:
    """Whether the events are heard in their best third-octave band, and not too loud as a whole.

    Contacts are measured in their loudest 20 ms, edit and refresh in their loudest 120 ms, everything else in
    its first 120 ms.
    """
    title("EFFECTS")
    if not events:
        print("  none")
        return
    ramp, body, size = SR // 100, round(0.12 * SR), 1 << 15
    edge = np.sin(np.linspace(0, np.pi / 2, ramp)) ** 2
    long, short = np.concatenate([edge, np.ones(body), edge[::-1]]).astype(np.float32), np.hanning(SR // 50).astype(np.float32)
    hz = np.arange(size // 2 + 1) * SR / size

    rows: dict[str, list[tuple[float, float, float]]] = defaultdict(list)
    for event in events:
        start = round(event["at"] * SPF)
        brief = event["kind"] in SHORT
        window = short if brief else long
        start -= ramp
        if brief or event["kind"] in LATE:
            a, reach = max(start, 0), SR // 10 if brief else SR // 2
            heard = (effects[a : a + reach + len(window)] ** 2).sum(axis=1)
            start = a + int(fftconvolve(heard, window[::-1] ** 2, "valid").argmax())
        # 20 ms cannot tell low bands apart.
        edges = third_octaves(300 if brief else 100, 16000)
        index = np.searchsorted(hz, edges)
        mine, theirs = (spectrum_of(x, start, window, size) for x in (effects, music))
        sums = [np.concatenate([[0], np.cumsum(p, dtype=np.float64)]) for p in (mine, theirs)]
        own, other = (s[index[:, 1]] - s[index[:, 0]] for s in sums)
        # A band far under the strongest one of the effect does not carry it, however quiet the music is there.
        margin = np.where(own >= own.max() * 0.01, power_db(own) - power_db(other), -np.inf)
        best = int(margin.argmax())
        full = float(power_db(float(mine[hz >= 20].sum())) - power_db(float(theirs[hz >= 20].sum())))
        rows[event["kind"]].append((float(margin[best]), full, float(np.sqrt(edges[best].prod()))))
    print("  against the music                best third octave: median   worst  at Hz    full band: median    most")
    for kind, values in sorted(rows.items()):
        best, whole, where = (np.array(v) for v in zip(*values))
        limit = 6 if kind == "brand" else 3
        print(f"  {kind:10s} {len(values):4d}                               {np.median(best):+6.1f}  {best.min():+6.1f}  {np.median(where):5.0f}               {np.median(whole):+6.1f}  {whole.max():+6.1f}")
        least = 3 if kind in SHORT else 0
        if kind in AUDIBLE or kind in SHORT:
            check(np.median(best) >= least, f"{kind} is masked: {np.median(best):+.1f} dB in its best band, limit {least:+d}")
        check(np.median(whole) <= limit, f"{kind} is {np.median(whole):+.1f} dB over the music, limit {limit:+d}")
    times = np.sort([e["at"] / FPS for e in events])
    # The epsilon keeps an event exactly one second later out of the window.
    dense = int((np.searchsorted(times, times + 1 - 1e-6) - np.arange(len(times))).max())
    check(dense <= 12, f"{dense} effects within one second")
    print(f"  {len(events)} events, at most {dense} within one second")


# --- harmony and form ----------------------------------------------------------------------------------


def heard_until(note: Note) -> float:
    return note.frame + note.frames + (0 if note.part in HELD else RING)


def harmony(score: Score) -> None:
    title("HARMONY")
    notes = sorted((n for n in score.notes if n.role != "rhythm" and n.midi > 0), key=lambda n: n.frame)
    if not notes:
        check(False, "the score has no pitched notes")
        return
    clashes: list[str] = []
    sounding: list[Note] = []
    for note in notes:
        sounding = [n for n in sounding if heard_until(n) > note.frame]
        for other in sounding:
            shared = min(heard_until(note), heard_until(other)) - note.frame
            if abs(note.midi - other.midi) in (1, 13) and shared > 20:
                clashes.append(f"frame {note.frame:.0f}: {other.part} {name_of(other.midi)} and {note.part} {name_of(note.midi)} for {shared:.0f} frames")
        sounding.append(note)
    check(not clashes, f"{len(clashes)} semitones or minor ninths, first at {clashes[0] if clashes else ''}")
    print(f"  {len(notes)} pitched notes, {len(clashes)} semitones or minor ninths heard for more than 20 frames")
    for text in clashes[:12]:
        print(f"    {text}")
    # A note played a hair before its chord belongs to it.
    foreign = [n for n in notes if n.midi % 12 not in score.chord_at(n.frame + 3).tones]
    share = 100 * len(foreign) / len(notes)
    by_part: dict[str, int] = defaultdict(int)
    for n in foreign:
        by_part[f"{n.part}/{n.role}"] += 1
    check(share <= 8, f"{share:.1f} % of the notes are outside their chord")
    print(f"  outside their chord: {share:.1f} %  " + ", ".join(f"{k} {v}" for k, v in sorted(by_part.items())))
    gaps = [(a.end, b.start) for a, b in zip(score.chords, score.chords[1:]) if abs(a.end - b.start) > 0.01]
    check(not gaps and score.chords[0].start == 0 and abs(score.chords[-1].end - FRAMES) < 0.01, "the chords do not cover the film without gaps")


def form(score: Score, downbeats: list[float]) -> None:
    """Bars that recur note for note. Timing within a sixteenth and velocity are ignored, so humanising hides nothing."""
    title("REPETITION IN THE SCORE")
    bars = list(zip(downbeats, downbeats[1:]))
    contents: list[set] = [set() for _ in bars]
    starts = np.array(downbeats[:-1])
    for n in score.notes:
        bar = int(np.clip(np.searchsorted(starts, n.frame + 3, "right") - 1, 0, len(bars) - 1))
        a, b = bars[bar]
        grid = (b - a) / SIXTEENTHS
        contents[bar].add((n.part, n.midi, round((n.frame - a) / grid), round(n.frames / grid)))
    keys = [frozenset(c) for c in contents]
    first: dict[frozenset, int] = {}
    copies = []
    for i, key in enumerate(keys):
        if key and key in first:
            copies.append((i, first[key]))
        first.setdefault(key, i)
    longest, place = 0, (0, 0)
    run = np.zeros(len(keys) + 1, int)  # run[j]: length of the match that ends at bars i and j
    for i in range(len(keys)):
        for j in range(len(keys) - 1, i, -1):
            run[j + 1] = run[j] + 1 if keys[i] and keys[i] == keys[j] else 0
            if run[j + 1] > longest:
                longest, place = int(run[j + 1]), (i - int(run[j + 1]) + 1, j - int(run[j + 1]) + 1)
        run[: i + 2] = 0
    share = 100 * len(copies) / max(len(bars), 1)
    check(longest <= 2, f"{longest} bars recur exactly: bars {place[0] + 1} and {place[1] + 1}")
    check(share <= 5, f"{share:.1f} % of the bars are exact copies")
    print(f"  {len(bars)} bars, {len(copies)} exact copies ({share:.1f} %), longest repeated run {longest}" + (f" (bars {place[0] + 1} and {place[1] + 1})" if longest else ""))

    beat = float(np.median(np.diff(downbeats))) / 4
    played = np.zeros(FRAMES, bool)
    hits = sorted(n.frame for n in score.notes if n.role == "rhythm")
    for a, b in zip(hits, [*hits[1:], FRAMES]):
        # Two beats without a hit still belong to a groove, longer is a rest.
        played[int(max(a, 0)) : int(b if b - a <= 2 * beat else a + beat)] = True
    share = 100 * played.mean()
    check(share <= 60, f"percussion plays for {share:.0f} % of the film")
    print(f"  percussion plays for {share:.0f} % of the film")


def similarity(music: Array) -> None:
    """Finds places that sound alike (features) and places that are the same recording (waveform)."""
    title("REPETITION IN THE SOUND")
    rate = 12000
    mono = resample_poly(highpass(music, 40).mean(axis=1), 1, SR // rate).astype(np.float32)
    look_alikes(mono, rate)
    del mono
    waveform_repeats(music)


def look_alikes(mono: Array, rate: int) -> None:
    half = rate // 2
    frames = mono[: len(mono) // half * half].reshape(-1, half)
    power = np.abs(np.fft.rfft(frames * np.hanning(half), axis=1)) ** 2
    hz = np.arange(power.shape[1]) * rate / half
    chroma = np.zeros((len(power), 12))
    tonal = np.flatnonzero((hz > 100) & (hz < 2100))
    classes = np.round(12 * np.log2(hz[tonal] / 440)).astype(int) % 12
    for c in range(12):
        chroma[:, c] = np.sqrt(power[:, tonal[classes == c]].sum(axis=1))
    chroma /= np.maximum(np.linalg.norm(chroma, axis=1, keepdims=True), 1e-9)
    edges = np.geomspace(60, 5800, 13)
    coarse = np.stack([power_db(power[:, (hz >= a) & (hz < b)].sum(axis=1)) for a, b in zip(edges, edges[1:])], axis=1)
    coarse = (coarse - coarse.mean(axis=0)) / np.maximum(coarse.std(axis=0), 1e-6)
    features = np.concatenate([(chroma - chroma.mean(axis=0)) / np.maximum(chroma.std(axis=0), 1e-6), coarse], axis=1)
    n = 8  # half seconds, so 4 s
    if len(features) < 3 * n:
        return
    joined = np.stack([features[i : i + n].ravel() for i in range(len(features) - n + 1)]).astype(np.float32)
    joined /= np.maximum(np.linalg.norm(joined, axis=1, keepdims=True), 1e-9)
    alike = np.triu(joined @ joined.T, n)
    print("  most alike 4 s in harmony and tone (1 is the same): ", end="")
    texts = []
    for _ in range(3):
        i, j = np.unravel_index(alike.argmax(), alike.shape)
        texts.append(f"{alike[i, j]:.2f} at {clock(i / 2)} and {clock(j / 2)}")
        alike[max(i - n, 0) : i + n, max(j - n, 0) : j + n] = 0
    print("; ".join(texts))


def waveform_repeats(music: Array) -> None:
    """Every 3 s block, once a second, against the whole film: any recurrence of 4 s contains a full block.

    Only 150 Hz to 2 kHz counts: two equal bass notes are the same sine and would always match.
    """
    rate = 4000
    step = SR // rate
    fine = lowpass(highpass(music.mean(axis=1), 150), 2000)
    x = resample_poly(fine, 1, step).astype(np.float32)
    size = 3 * rate
    if len(x) < 3 * size:
        return
    energy = np.concatenate([[0], np.cumsum(x.astype(np.float64) ** 2)])
    local = energy[size:] - energy[:-size]  # energy of the block that starts at each sample
    floor = max(size * 1e-7, local.max() * 1e-5)
    starts = np.array([s for s in range(0, len(x) - size, rate) if local[s] > floor])
    n = scipy.fft.next_fast_len(len(x) + size, real=True)
    whole = scipy.fft.rfft(x, n, workers=-1)
    scale = np.where(local > floor, 1 / np.sqrt(np.maximum(local, floor)), 0).astype(np.float32)
    best: list[tuple[float, int, int]] = []
    for group in np.array_split(starts, max(1, len(starts) // 12)):
        blocks = np.stack([x[s : s + size] for s in group])
        match = scipy.fft.irfft(whole * np.conj(scipy.fft.rfft(blocks, n, axis=1, workers=-1)), n, axis=1, workers=-1)[:, : len(local)]
        match *= scale
        for row, s in zip(match, group):
            row[: s + 4 * rate] = -1  # later places only, earlier ones were compared the other way round
            j = int(row.argmax())
            best.append((float(row[j]) / np.sqrt(local[s]), int(s), j))

    def alike(a: int, b: int, n: int) -> float:
        p, q = fine[a : a + n], fine[b : b + n]
        return float(p @ q) / max(float(np.sqrt((p @ p) * (q @ q))), 1e-9)

    def four_seconds(s: int, j: int) -> float:
        """The best correlation of 4 s around a match, aligned to the sample: half a step at the low rate hides a copy."""
        long, reach = 4 * SR, SR // 10
        a, b = s * step, j * step
        shifts = [d for d in range(-step, step + 1) if b + d + size * step <= len(fine)]
        b += max(shifts, key=lambda d: alike(a, b + d, size * step))
        return max((alike(a - k, b - k, long) for k in range(0, SR + 1, reach) if a >= k and b - k + long <= len(fine)), default=0.0)

    best.sort(reverse=True)
    exact = [(four_seconds(s, j), s, j) for _, s, j in best[:40]]
    copied = sorted((s, j) for c, s, j in exact if c > 0.9)
    check(not copied, "the same 4 s of sound recur: " + ", ".join(f"{clock(s / rate)} at {clock(j / rate)}" for s, j in copied[:6]))
    if best:
        c, s, j = best[0]
        print(f"  most alike waveform: {c:.2f} over 3 s, {max(exact)[0]:.2f} over 4 s ({clock(s / rate)} and {clock(j / rate)}), limit 0.90")


# --- spectrum ------------------------------------------------------------------------------------------


def average_spectrum(x: Array) -> tuple[Array, Array]:
    size = 1 << 14
    mono = x.mean(axis=1)[: LENGTH // size * size].reshape(-1, size)
    window = np.hanning(size).astype(np.float32)
    power = np.zeros(size // 2 + 1)
    for part in np.array_split(mono, max(1, len(mono) // 128)):
        power += (np.abs(scipy.fft.rfft(part * window, axis=1, workers=-1)) ** 2).sum(axis=0)
    return np.arange(len(power)) * SR / size, power


def spectrum(files: dict[str, Array]) -> None:
    title("SPECTRUM  (dB of the whole)     -60  60-120 120-300 300-1k   1-4k  4-10k    10k+")
    edges = (20, 60, 120, 300, 1000, 4000, 10000, 24000)
    for name, x in files.items():
        hz, power = average_spectrum(to_float(x))
        parts = np.array([power[(hz >= a) & (hz < b)].sum() for a, b in zip(edges, edges[1:])])
        if parts.sum() <= 0:
            print(f"  {name:12s} silent")
            continue
        print(f"  {name:24s}  " + " ".join(f"{v:7.1f}" for v in np.maximum(power_db(parts / parts.sum()), -99)))
        if name == "mix":
            slope(hz, power)


def slope(hz: Array, power: Array) -> None:
    """Third octaves of pink noise are level; music falls steadily from there. Compares two regions with a line through the rest."""
    bands = third_octaves(60, 8500)
    level = np.array([power_db(power[(hz >= a) & (hz < b)].mean() * (b - a)) for a, b in bands])
    octave = np.log2(np.sqrt(bands.prod(axis=1)) / 1000)
    for lo, hi, limit in ((200, 400, 6.0), (2500, 5000, 4.0)):
        inside = (octave >= np.log2(lo / 1000) - 0.01) & (octave <= np.log2(hi / 1000) + 0.01)
        line = np.polyfit(octave[~inside], level[~inside], 1)
        over = float((level - np.polyval(line, octave))[inside].mean())
        text = f"{lo}-{hi} Hz is {over:+.1f} dB against the slope of {line[0]:.1f} dB per octave"
        print(f"      {text}")
        if over > limit:
            warnings.append(text)


# --- pictures ------------------------------------------------------------------------------------------


def write_png(path: Path, pixels: Array) -> None:
    """8-bit RGB, shape (height, width, 3)."""
    height, width, _ = pixels.shape

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    rows = np.concatenate([np.zeros((height, 1), np.uint8), pixels.astype(np.uint8).reshape(height, -1)], axis=1)
    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    path.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows.tobytes(), 6)) + chunk(b"IEND", b""))


def spectrogram(name: str, x: Array, first: int = 0, last: int = LENGTH, width: int = 1800, height: int = 512) -> None:
    """30 Hz to 18 kHz, logarithmic, 90 dB from dark to light. Thin lines: chapters, or seconds in an excerpt."""
    size = 1 << 13
    mono = np.pad(x[first:last].mean(axis=1), size // 2)
    starts = np.linspace(0, len(mono) - size, width).astype(int)
    hz = np.geomspace(18000, 30, height) * size / SR
    image = np.zeros((height, width), np.float32)
    window = np.hanning(size).astype(np.float32)
    for columns in np.array_split(np.arange(width), max(1, width // 200)):
        power = np.abs(scipy.fft.rfft(np.stack([mono[s : s + size] for s in starts[columns]]) * window, axis=1, workers=-1)) ** 2
        # Where a picture row covers several bins, the strongest one is shown.
        wide = maximum_filter1d(power, 5, axis=1)
        low = hz.astype(int)
        part = hz - low
        fine = power[:, low] * (1 - part) + power[:, low + 1] * part
        image[:, columns] = power_db(np.where(hz > 200, wide[:, low], fine)).T
    shade = np.clip((image - image.max() + 90) / 90, 0, 1)
    stops = np.array([[8, 10, 24], [38, 32, 96], [140, 48, 122], [232, 104, 72], [252, 236, 176]])
    pixels = np.stack([np.interp(shade, np.linspace(0, 1, len(stops)), stops[:, c]) for c in range(3)], axis=2)
    whole = first == 0 and last == LENGTH
    marks = [c["from"] * SPF for c in CHAPTERS.values()] if whole else range(first, last, SR)
    for mark in marks:
        column = min(int((mark - first) / (last - first) * width), width - 1)
        pixels[:, column] = pixels[:, column] * 0.6 + 80
    target = BUILD / f"spectrogram-{name}.png"
    write_png(target, pixels)
    print(f"  {target}")


def pictures(files: dict[str, Array], events: list[dict]) -> None:
    title("SPECTROGRAMS")
    for name in ("mix", *MUSIC_STEMS, "effects"):
        spectrogram(name, to_float(files[name]))
    if events:
        # The 20 s with the most effects.
        times = np.sort([e["at"] * SPF for e in events])
        length = min(20 * SR, LENGTH)
        busiest = times[int((np.searchsorted(times, times + length) - np.arange(len(times))).argmax())]
        first = int(np.clip(busiest - SR // 2, 0, LENGTH - length))
        spectrogram("effects-excerpt", to_float(files["effects"]), first, first + length)


def main(spectrograms: bool = False) -> int:
    import effects as sounds
    import score as writing

    began = time.perf_counter()
    files = read_files()
    sidecar()
    if files is not None:
        score = writing.compose()
        events = sounds.scheduled()
        mix, music, effects = (to_float(files[name]) for name in ("mix", "music", "effects"))
        loudness(mix, music)
        stereo(mix)
        del mix
        clicks(music, {s: files[s] for s in MUSIC_STEMS})
        cues(effects, events, sounds.dropped())
        effects_heard(effects, music, events)
        del effects
        harmony(score)
        form(score, writing.bar_starts())
        similarity(music)
        del music
        spectrum(files)
        if spectrograms:
            pictures(files, events)
    for text in warnings:
        print(f"\nWARNING  {text}")
    print("\n" + ("OK: every limit is met" if not problems else f"{len(problems)} PROBLEMS\n  " + "\n  ".join(problems)))
    print(f"analysed in {time.perf_counter() - began:.0f} s")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="Measures the sound of the film.")
    parser.add_argument("--spectrogram", action="store_true", help="write spectrograms to audio/build/")
    parser.add_argument("--fixture-sounds", action="store_true", help="expect the sounds of audio/build/sounds.fixture.json")
    sys.exit(main(parser.parse_args().spectrogram))
