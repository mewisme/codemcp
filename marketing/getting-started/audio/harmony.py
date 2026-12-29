"""The bar grid, chord symbols and the rules of the counterpoint."""

import math
import re
from dataclasses import dataclass
from itertools import pairwise

from common import BEATS, CHAPTERS, FRAMES, HELD, NAMES, Note, cue, name_of

TEMPO = {  # beats a minute; each chapter takes the nearest whole number of bars
    "intro": 90, "why": 91, "trip": 94, "activate": 92, "pick": 90, "claude": 92, "decide": 86, "build": 97,
    "chatgpt": 92, "cloudflare": 92, "other": 93, "bearer": 89, "recover": 87, "close": 90,
}
ANY_TEMPO = 91  # of a chapter that nobody has written for
STRAY = 0.06  # how far a tempo may be from it before a stretch gets a bar of two or three beats
PROOF = cue("success", "bld.refresh", 0.45)  # the page is back and the choice is still there
MEET = cue("join", "intro.mark", 0.35)
HINT = cue("brand", "intro.mark", 0.55)
SIGNATURE = cue("brand", "end.line", 0.45)
# what the score is called from these frames on: a downbeat falls exactly on each
ON_CUE = {
    "intro.meet": ("intro", MEET), "bld.summit": ("build", cue("success", "bld.run", 0.70)),
    "bld.peak": ("build", PROOF), "end.home": ("close", SIGNATURE),
}
RELEASE_HEARD = 0.4  # share of a release that still counts as sounding
BREATH = 75  # frames before the page reloads by which the music holds still
RING = 20  # frames a struck string or bar goes on after the note ends
TOUCH = 20  # frames two notes may overlap before their interval matters
DRUMS = ("kick", "brush", "shaker", "rim")
RANGES = {
    "piano": (28, 93), "vibes": (55, 88), "harp": (40, 86), "pizz": (40, 76), "viola": (48, 76), "cello": (36, 67),
    "pad": (40, 81), "pulse": (48, 86), "lead": (55, 86), "sub": (26, 48),
}


@dataclass(frozen=True)
class BarSlot:
    """One bar of the film. `story` is a beat id, a name of ON_CUE, or '<either or chapter>.link' for a short last bar."""

    chapter: str
    index: int  # in the chapter
    story: str
    start: float
    end: float
    beats: int = 4

    @property
    def beat(self) -> float:
        return (self.end - self.start) / self.beats


def beats_in(frames: float, tempo: float) -> int:
    """Whole bars when their tempo is near enough, or else a short bar at the end: of two beats, or of three."""
    ideal = frames * tempo / 3600
    whole = 4 * max(1, math.floor(ideal / 4 + 0.5))
    if whole >= 20 or abs(whole / ideal - 1) <= STRAY:
        return whole
    near = [n for n in range(max(2, math.floor(ideal) - 2), math.ceil(ideal) + 3)]
    even = min((n for n in near if n % 2 == 0), key=lambda n: abs(n - ideal))
    if abs(even / ideal - 1) <= STRAY * 1.5:
        return even
    return min((n for n in near if n % 4 != 1), key=lambda n: abs(n - ideal))


def grid() -> list[BarSlot]:
    """Every chapter starts on a downbeat, and so does ON_CUE; the story beats move to the nearest bar line.

    The stretches between those points have their own tempo.
    """
    slots = []
    for chapter, span in CHAPTERS.items():
        points = [(span["from"], chapter), *((at, name) for name, (c, at) in ON_CUE.items() if c == chapter), (span["to"], "")]
        for (a, name), (b, _) in pairwise(points):
            slots += _stretch(chapter, name, a, b, sum(s.chapter == chapter for s in slots))
    return slots


def _stretch(chapter: str, name: str, start: float, end: float, before: int) -> list[BarSlot]:
    """The bars between two cues, all at one tempo."""
    beats = beats_in(end - start, TEMPO.get(chapter, ANY_TEMPO))
    length = 4 * (end - start) / beats
    firsts = [(0, name)] if name in ON_CUE else []
    for story, b in BEATS.items():
        if b["chapter"] == chapter and start <= b["from"] < end:
            first = math.floor((b["from"] - start) / length + 0.5)
            if story == "bld.refresh":
                # The held breath has begun when the page reloads, however soon in the beat that is.
                breath = math.floor((cue("refresh", story, 0.35) - BREATH - start) / length)
                first = max(min(first, breath), firsts[-1][0] + 1 if firsts else 0)
            firsts.append((first, story))
    slots = []
    for i in range(max(1, beats // 4)):
        story = [s for first, s in firsts if first <= i][-1]
        stop = end if 4 * (i + 1) >= beats else start + (i + 1) * length
        slots.append(BarSlot(chapter, before + i, story, start + i * length, stop, min(4, beats)))
    if beats > 4 and beats % 4:
        slots.append(BarSlot(chapter, before + len(slots), f"{name}.link", start + len(slots) * length, end, beats % 4))
    return slots


# --- chords ------------------------------------------------------------------------------------------

QUALITIES = {
    "": (0, 4, 7), "m": (0, 3, 7), "5": (0, 7), "sus2": (0, 2, 7), "sus4": (0, 5, 7),
    "add9": (0, 4, 7, 2), "madd9": (0, 3, 7, 2), "69": (0, 4, 7, 9, 2),
    "7": (0, 4, 7, 10), "9": (0, 4, 7, 10, 2), "m7": (0, 3, 7, 10), "m9": (0, 3, 7, 10, 2),
    "m11": (0, 3, 7, 10, 2, 5), "maj7": (0, 4, 7, 11), "maj9": (0, 4, 7, 11, 2),
    "7sus4": (0, 5, 7, 10), "9sus4": (0, 5, 7, 10, 2),
}


def tones_of(symbol: str) -> tuple[int, ...]:
    """Pitch classes, root first; a slash bass that is not in the chord comes last."""
    m = re.fullmatch(r"([A-G][#b]?)([^/]*)(?:/([A-G][#b]?))?", symbol)
    if not m:
        raise ValueError(symbol)
    tones = tuple((_class(m[1]) + i) % 12 for i in QUALITIES[m[2]])
    if m[3] and _class(m[3]) not in tones:
        tones += (_class(m[3]),)
    return tones


def _class(name: str) -> int:
    return (NAMES[name[0]] + name.count("#") - name.count("b")) % 12


# --- rules -------------------------------------------------------------------------------------------


def heard_until(n: Note) -> float:
    return n.frame + n.frames + (n.release * 60 * RELEASE_HEARD if n.part in HELD else RING)


def _together(notes: list[Note]) -> list[tuple[Note, Note, float]]:
    """Pairs that sound together for longer than a touch, lower note first, with the frames they share."""
    pitched = sorted((n for n in notes if n.midi), key=lambda n: n.frame)
    pairs, active = [], []
    for n in pitched:
        active = [a for a in active if heard_until(a) - n.frame > TOUCH]
        for a in active:
            shared = min(heard_until(a), heard_until(n)) - n.frame
            if shared > TOUCH:
                pairs.append((*sorted((a, n), key=lambda x: x.midi), shared))
        active.append(n)
    return pairs


def clashes(notes: list[Note] | tuple[Note, ...]) -> list[tuple[Note, Note, float]]:
    """Pairs that rub: a semitone, a minor ninth, or a major seventh below E3."""
    return [
        (a, b, shared) for a, b, shared in _together(list(notes))
        if b.midi - a.midi in (1, 13) or (b.midi - a.midi == 11 and a.midi < 52)
    ]


def rubs(notes: list[Note], n: Note) -> bool:
    """Whether `n` clashes with or muddies any of the others."""
    pairs = [(a, b) for a, b, _ in _together(notes) if n in (a, b)]
    return any(b.midi - a.midi in (1, 2, 13) or (b.midi - a.midi == 11 and a.midi < 52) or (a.midi < 48 and 0 < b.midi - a.midi < 7) for a, b in pairs)


def muddy(notes: list[Note]) -> list[str]:
    """Bed notes closer than a fifth below C3."""
    return [
        f"{a.frame:.0f}: {a.part} {name_of(a.midi)} under {b.part} {name_of(b.midi)}"
        for a, b, _ in _together(notes) if a.midi < 48 and 0 < b.midi - a.midi < 7
    ]


def holes(notes: list[Note], limit: float = 36) -> list[tuple[float, float]]:
    """Stretches without any note held, longer than `limit` frames."""
    spans = sorted((n.frame, n.frame + n.frames) for n in notes)
    out, end = [], 0.0
    for start, stop in spans:
        if start - end > limit:
            out.append((end, start))
        end = max(end, stop)
    return out


def gaps_in_chords(chords) -> bool:
    return chords[0].start != 0 or chords[-1].end != FRAMES or any(a.end != b.start for a, b in pairwise(chords))
