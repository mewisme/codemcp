"""The score: one piece in thirteen chapters of 4/4 bars, 82 to 103 beats a minute. A bar of two or three beats may
stand before or after a cue of the picture, see `harmony.grid`.

The theme, written over D. '.' prolongs, '|' is a bar line, a beat has two eighths.

    it asks      F#4 . . E4  A4 . . .  |  B4 .  A4 .  E4 . . .
    it answers   B4 . . A4  F#4 .  A4 .  |  F#4 . . E4  A4 . . .  |  D5

It opens with 3 2 5, the first three notes of the brand signature (F#5 E5 A4 D5, 3 2 5 1), and the answer ends with all
four of them. The last one is missing until the page has been refreshed: before that every phrase stops on 2, 3, 5
or 6, and the tonic never falls on a strong beat. `bld.refresh` holds the A alone; `bld.peak` starts with the D, on
the frame where the page is back (its "success", within a second after "refresh"). `end.home` brings the last D again,
low, while the effects play the signature above it.

The notes are written in `score_bars.py`. This module fits the bars to the film and plays them.
"""

import random
import re
from collections import defaultdict
from dataclasses import dataclass, replace
from itertools import cycle, groupby, pairwise

from common import BEATS, CHAPTERS, FRAMES, Chord, Note, Score, name_of, pitch
from harmony import (
    DRUMS as DRUM_PARTS, HINT, PROOF, RANGES, RELEASE_HEARD, SIGNATURE, BarSlot, clashes, gaps_in_chords, grid, heard_until, holes, muddy, rubs, tones_of,
)
from loudness import jumps, median, peaks
from score_bars import DRUMS, MUSIC, Bar, Section
from score_files import write_files as _write_files

FADED = FRAMES - 45  # everything is silent from here
LAST_RELEASE = 0.6  # seconds, for whatever is held in the last chord
SILENT_AFTER = 1.25  # a synth release is silent after this many times its length
LAST_LIFT = FADED - LAST_RELEASE * SILENT_AFTER * 60
QUIETEST, LOUDEST = 0.22, 0.62
WEIGHT = {"lh": 0.86, "piano": 1.1, "vibes": 1.0, "lead": 1.02, "cello": 1.0, "harp": 1.0, "pizz": 0.95, "viola": 0.95, "pulse": 0.86, "pad": 0.8, "sub": 0.9}
# seconds
ATTACK = {"lead": 0.18, "viola": 0.35, "cello": 0.3, "sub": 0.12}
RELEASE = {"lead": 0.7, "viola": 0.8, "cello": 0.8, "sub": 0.5}
STROKES = {"g": 0.68, "x": 0.95, "X": 1.1}
DRUM_WEIGHT = {"kick": 1.0, "brush": 0.86, "shaker": 0.8, "rim": 0.82}
LONGEST_PAD = 5  # bars a pad voice may stay on one note before it breathes
OVERLAP = 30  # frames a pad voice may go on under the next chord, if it agrees with it
LIFT = 3  # frames of air between neighbour notes of one struck line
STEEP = 7.5  # LU of estimated change within a second; the real one is up to 2 LU more
PAYOFF = 0.7  # LU by which the return of the page is louder than any other 10 s
# LU by which the median of a story beat stays under that of a chapter, or of the film
QUIET = {"cl.code": (3.0, ""), "cl.scope": (3.0, ""), "bld.filter": (3.0, ""), "dec.deny": (3.5, "decide")}
FIGURE = re.compile(r"[A-G][#b]?\d [.\d]{16}")
LINES = ("sub", "lh", "piano", "vibes", "lead", "viola", "cello", "harp", "pizz", "pulse")
PERCUSSION = 0.6  # largest share of the bars
ROLES = {"th": "theme", "an": "answer"}


@dataclass(frozen=True)
class Placed:
    """A written bar at its place in the film."""

    slot: BarSlot
    bar: Bar
    section: Section
    at: float  # 0 to 1 through the section

    @property
    def key(self) -> str:
        return self.bar.key or self.section.key

    def level(self, part: str = "", beat: float = 0) -> float:
        a, b = self.section.v
        return (a + (b - a) * self.at) * WEIGHT.get(part, 1) + (0.012 if part and beat == 0 else 0)

    @property
    def bright(self) -> float:
        a, b = self.section.bright
        return a + (b - a) * self.at


def bar_starts() -> list[float]:
    """The film frame of every downbeat, and FRAMES at the end."""
    return [float(s.start) for s in grid()] + [float(FRAMES)]


# --- form --------------------------------------------------------------------------------------------


def fit(bars: list[Bar], count: int) -> list[Bar]:
    """The section in `count` bars: without the bars it can spare, or with the ones written for a longer take.

    A bar that goes takes the bars joined to it along, and a spare bar may fill what is left open. Spare bars come
    in before the last phrase, which leads into the next section. After them the single bars come round again.
    """
    out = [b for b in bars if not b.extra]
    spare = sorted((b for b in bars if b.extra), key=lambda b: b.extra)
    single = [b for b, after in zip(bars, [*bars[1:], None]) if not b.join and not (after and after.join)]
    again = cycle(single) if len(single) > 4 else iter(())  # not within four bars
    while len(out) > count and any(b.drop for b in out):
        first = min((i for i, b in enumerate(out) if b.drop), key=lambda i: out[i].drop)
        last = first + 1
        while last < len(out) and out[last].join:
            last += 1
        del out[first:last]
    while len(out) > count:  # too short for what is written: a whole beginning rather than an end without one
        out.pop(-1 if out[-1].join else 0)
    while len(out) < count:
        free = [i for i in range(1, len(out)) if not out[i].join]
        where = free[-1] if free else len(out)
        held = out[where - 1]
        still = Bar(held.chord.split()[-1], held.pad.split("|")[-1], held.sub)
        out.insert(where, spare.pop(0) if spare else next(again, still))
    return out


def _neighbour(slots: list[BarSlot], i: int) -> str:
    """The section before a bar, or after it where a chapter begins, for a beat that nobody has written for."""
    near = [*reversed(slots[:i]), *slots[i + 1:]]
    near.sort(key=lambda s: s.chapter != slots[i].chapter)
    return next(s.story for s in near if s.story in MUSIC and not s.story.endswith(".link"))


def layout() -> list[Placed]:
    """The written bars at their places. A beat without music of its own is taken over by its neighbour."""
    slots = grid()
    for i, slot in enumerate(slots):
        if slot.story not in MUSIC:
            slots[i] = replace(slot, story=_neighbour(slots, i))
    for before, i in zip(slots, range(1, len(slots))):  # a short last bar can depend on what it follows
        if slots[i].story.endswith(".link") and f"{before.story}.link" in MUSIC:
            slots[i] = replace(slots[i], story=f"{before.story}.link")
    placed = []
    for story, group in groupby(slots, key=lambda s: s.story):
        section, slots = MUSIC[story], list(group)
        for i, (slot, bar) in enumerate(zip(slots, fit(section.bars, len(slots)), strict=True)):
            placed.append(Placed(slot, bar, section, i / max(1, len(slots) - 1)))
    return placed


# --- playing -----------------------------------------------------------------------------------------


def place_in_chord(midi: int) -> float:
    """A bed voice between G3 and G4 stands back, where the tune and everybody else are; one above it may shine."""
    return 0.9 if 55 <= midi <= 67 else 1.08 if midi > 67 else 1.0


def clamp(v: float) -> float:
    return round(min(LOUDEST, max(QUIETEST, v)), 3)


def read_line(text: str) -> tuple[str, list[tuple[float, float, tuple[int, ...]]]]:
    """(role, [(beat, beats held, midi notes)]) of a written line."""
    head, _, rest = text.partition(" ")
    role = ROLES.get(head, "bed")
    beat, out = 0.0, []
    for token in (rest if head in ROLES else text).split():
        names, _, length = token.partition(":")
        step, _, ring = length.partition("~")
        if names != "-":
            out.append((beat, float(ring or step), tuple(pitch(n) for n in names.split("+"))))
        beat += float(step)
    return role, out


def play_line(p: Placed, field: str, rng: random.Random) -> list[Note]:
    text = getattr(p.bar, field)
    part = "piano" if field == "lh" else field
    role, events = read_line(text)
    if field == "sub":
        role = "bass"
    top = max((max(m) for _, _, m in events), default=0)
    notes = []
    for beat, beats, midis in events:
        if beat >= p.slot.beats:  # a short bar
            break
        for i, midi in enumerate(midis):
            v = p.level(field, beat) + rng.uniform(-0.01, 0.01)
            if role != "bed":  # a phrase leans on its highest note and lets the last one go
                v += 0.02 * (midi == top) - 0.025 * (beat % 1 != 0) - 0.015 * (beat == events[-1][0] and len(events) > 1)
            elif field == "piano":  # a few single notes far above the others
                v *= 0.85
            v = clamp(v)
            start, frames = p.slot.start + beat * p.slot.beat, beats * p.slot.beat
            if beats <= 4 - beat:  # not written to ring into the next bar
                frames = min(frames, p.slot.end - start)
            note = Note(part, midi, start + 1.3 * i, frames - 1.3 * i, v, bright=round(p.bright * 0.6 + v * 0.5, 3), role=role)
            if part in RELEASE:
                swell = ((0, clamp(v * 0.85)), (frames * 0.45, v), (frames, clamp(v * 0.85)))
                note = replace(note, dynamics=swell, attack=ATTACK[part], release=RELEASE[part], bright=round(p.bright, 3))
            notes.append(note)
    return notes


def ladder(low: str, top: int, tones: tuple[int, ...], others: list[int]) -> list[int]:
    """The tones of the chord from `low` upwards that do not rub against what the other parts play."""
    first = pitch(low)
    return [m for m in range(first, top + 1) if m % 12 in tones and all(abs(m - o) not in (1, 13) for o in others)]


def play_figure(p: Placed, part: str, chords: list[Chord], others: list[Note], rng: random.Random) -> list[Note]:
    low, steps = getattr(p.bar, part).split()
    length = 4 * p.slot.beats
    hits = [i for i, c in enumerate(steps[:length]) if c != "."]
    sixteenth = p.slot.beat / 4
    notes = []
    for i, following in pairwise([*hits, length]):
        start = p.slot.start + i * sixteenth
        chord = next(c for c in chords if c.start - 0.01 <= start < c.end - 0.01)
        around = [n.midi for n in others if n.frame < chord.end and n.frame + n.frames > chord.start + 1]
        rungs = ladder(low, RANGES[part][1], chord.tones, around)
        v = clamp(p.level(part, i) * place_in_chord(rungs[int(steps[i])]) - 0.03 * (i % 4 != 0) + 0.012 * int(steps[i]) / 5 + rng.uniform(-0.012, 0.012))
        frames = min(following - i, 6) * sixteenth * 0.94
        notes.append(Note(part, rungs[int(steps[i])], start, frames, v, bright=round(p.bright + 0.02 * int(steps[i]), 3)))
    return notes


def play_drums(p: Placed, rng: random.Random) -> list[Note]:
    names = {name[0]: name for name in DRUM_PARTS}
    notes = []
    for voice in DRUMS[p.bar.drums].split(";"):
        part, steps = names[voice[0]], voice[2:]
        assert len(steps) == 16, voice
        for i, stroke in enumerate(steps[:4 * p.slot.beats]):
            if stroke != ".":
                v = clamp((p.level() * DRUM_WEIGHT[part] + rng.uniform(-0.012, 0.012)) * STROKES[stroke])
                late = 0.0 if part == "kick" else rng.uniform(0, 0.9)
                notes.append(Note(part, 0, p.slot.start + i * p.slot.beat / 4 + late, 6, v, role="rhythm"))
    return notes


def play_pads(placed: list[Placed]) -> list[Note]:
    """Voices that two neighbouring chords share stay; the others make room before they move."""
    spans: list[tuple[float, float, set[int], Placed]] = []
    for p in placed:
        voicings = p.bar.pad.split("|") if p.bar.pad else [""]
        length = (p.slot.end - p.slot.start) / len(voicings)
        for i, voicing in enumerate(voicings):
            end = p.slot.end if i == len(voicings) - 1 else p.slot.start + (i + 1) * length
            spans.append((p.slot.start + i * length, end, {pitch(n) for n in voicing.split()}, p))
    notes, running = [], {}
    for i, (start, end, voices, p) in enumerate(spans):
        following = spans[i + 1][2] if i + 1 < len(spans) else set()
        for midi in sorted(voices):
            begun = running.setdefault(midi, i)
            first = spans[begun][0]
            long = end - first > (LONGEST_PAD - 0.5) * p.slot.beat * 4
            if midi in following and not long:
                continue
            del running[midi]
            release = 2.5 if not following else 2.0 if midi in following else 1.4
            frames = end - first
            if midi not in following:
                frames -= max(0, release * 60 * RELEASE_HEARD - 14)
            inside = spans[begun:i + 1]
            lean = place_in_chord(midi)
            swell = [(0.0, clamp(inside[0][3].level("pad") * lean * 0.85))]
            swell += [((a + b) / 2 - first, clamp(q.level("pad") * lean)) for a, b, _, q in inside if (a + b) / 2 - first < frames]
            swell.append((frames, clamp(p.level("pad") * lean * 0.82)))
            attack = 0.9 if spans[begun - 1][2] and begun else 1.5
            v = max(v for _, v in swell)
            notes.append(Note("pad", midi, first, frames, v, tuple(swell), round(inside[len(inside) // 2][3].bright, 3), attack, release))
    return notes


def tidy(notes: list[Note]) -> list[Note]:
    """One key cannot sound twice: a repeated note ends the earlier one. Nothing outlasts the fade of the film."""
    by_key: dict[tuple[str, int], list[Note]] = defaultdict(list)
    out = [n for n in notes if not n.midi]
    for n in sorted(notes, key=lambda n: (n.frame, -n.v)):
        if n.midi:
            by_key[n.part, n.midi].append(n)
    for played in by_key.values():
        for n, following in zip(played, [*played[1:], None], strict=True):
            end = min(n.frame + n.frames, FADED)
            if n.dynamics and end > LAST_LIFT:  # the last chord is let go at once, and the piano rings on under it
                n, end = replace(n, release=LAST_RELEASE), LAST_LIFT
            if following:
                if following.frame - n.frame < 2:
                    continue
                end = min(end, following.frame - (0 if n.part == "pad" else 2))
            frames = end - n.frame
            if frames < 6:  # it would start in the fade
                continue
            dynamics = tuple(d for d in n.dynamics[:-1] if d[0] < frames) + ((frames, n.dynamics[-1][1]),) if n.dynamics else ()
            out.append(replace(n, frames=frames, dynamics=dynamics))
    return sorted(out, key=lambda n: (n.frame, n.part, n.midi))


def legato(notes: list[Note]) -> list[Note]:
    """Bar lines are bridged: a pad voice goes on under the next chord unless it rubs or blurs. A struck note
    makes room for a following neighbour in the same line."""
    out = []
    pitched = [n for n in notes if n.midi]
    for n in notes:
        end = n.frame + n.frames
        if n.part == "pad" and end < LAST_LIFT - 1:
            longer = replace(n, frames=n.frames + 20 + OVERLAP)
            until = heard_until(longer)
            near = [m for m in pitched if m is not n and m.frame < until and heard_until(m) > n.frame]
            same = [m.frame for m in near if m.part == "pad" and m.midi == n.midi and m.frame > n.frame]
            if not same and not rubs([longer, *near], longer):
                *swell, (_, last) = n.dynamics
                n = replace(longer, dynamics=(*swell, (longer.frames, last)))
        elif n.midi and not n.dynamics:
            following = [
                m.frame for m in pitched
                if n.frame < m.frame and -LIFT < end - m.frame < 12
                and (abs(m.midi - n.midi) in (1, 13) or m.part == n.part and abs(m.midi - n.midi) == 2)
            ]
            if following:
                n = replace(n, frames=min(n.frames, min(following) - LIFT - n.frame))
        out.append(n)
    return out


def chords_of(p: Placed) -> list[Chord]:
    symbols = p.bar.chord.split()
    half = (p.slot.start + p.slot.end) / 2
    ends = [(p.slot.start, p.slot.end)] if len(symbols) == 1 else [(p.slot.start, half), (half, p.slot.end)]
    return [Chord(a, b, s, tones_of(s), p.key) for (a, b), s in zip(ends, symbols, strict=True)]


def compose() -> Score:
    placed = layout()
    chords = [c for p in placed for c in chords_of(p)]
    notes = play_pads(placed)
    for p in placed:
        rng = random.Random(f"{p.slot.story} {p.slot.index}")
        inside = [n for n in notes if n.frame < p.slot.end - 1 and n.frame + n.frames > p.slot.start + 1]
        written = [f for f in LINES if getattr(p.bar, f)]
        figures = [f for f in written if FIGURE.fullmatch(getattr(p.bar, f))]
        for field in written:
            if field not in figures:
                inside += play_line(p, field, rng)
        for part in figures:
            inside += play_figure(p, part, chords_of(p), inside, rng)
        if p.bar.drums:
            inside += play_drums(p, rng)
        seen = set(notes)
        notes += [n for n in inside if n not in seen]
    score = Score(tuple(legato(tidy(notes))), tuple(chords))
    early = arrivals(score, PROOF)
    assert not early, f"the theme comes home too early: {early}"
    return score


def write_files(score: Score) -> None:
    _write_files(score, layout_symbols=[(p.slot, p.bar.chord, p.key) for p in layout()])


# --- reading it over ---------------------------------------------------------------------------------


def arrivals(score: Score, before: float) -> list[str]:
    """Theme phrases that stop on anything but 2, 3, 5 or 6 of their key before the given frame, or stress the tonic."""
    out, slots = [], grid()
    theme = [n for n in score.notes if n.role == "theme" and n.frame < before - 10]
    for n in theme:
        slot = next(s for s in slots if n.frame < s.end - 0.5)
        strong = abs((n.frame - slot.start) / slot.beat % 2) < 0.05
        if strong and (n.midi - tones_of(score.chord_at(n.frame + 1).key)[0]) % 12 == 0:
            out.append(f"{n.frame:.0f} {name_of(n.midi)} on a strong beat")
    for n, following in zip(theme, [*theme[1:], None], strict=True):
        if following and following.frame - (n.frame + n.frames) < 60:
            continue
        key = score.chord_at(n.frame).key
        degree = (n.midi - tones_of(key)[0]) % 12
        if degree not in (2, 3, 4, 7, 8, 9):
            out.append(f"{n.frame:.0f} {name_of(n.midi)} in {key}")
    return out


def _shape(notes: list[Note], slot: BarSlot, everything: bool) -> tuple:
    here = [n for n in notes if slot.start - 0.5 <= n.frame < slot.end - 0.5 and (everything or n.role not in ("theme", "answer"))]
    low = min((n.midi for n in here if n.midi), default=0)
    return tuple(sorted((n.part, round((n.frame - slot.start) / slot.beat * 4), n.midi - low if n.midi else 0) for n in here))


def faults(score: Score) -> list[str]:
    """Everything a careful reader would mark in the score."""
    notes = list(score.notes)
    out = [f"clash {a.frame:.0f} {a.part} {name_of(a.midi)} / {b.frame:.0f} {b.part} {name_of(b.midi)} for {s:.0f}" for a, b, s in clashes(notes)]
    out += [f"muddy {m}" for m in muddy(notes)]
    out += [f"silence {a:.0f} to {b:.0f}" for a, b in holes(notes)]
    if gaps_in_chords(score.chords):
        out.append("chords are not contiguous")
    for n in notes:
        if n.midi and not RANGES[n.part][0] <= n.midi <= RANGES[n.part][1]:
            out.append(f"range {n.part} {name_of(n.midi)} at {n.frame:.0f}")
        if n.frame < 0 or n.frames <= 0 or n.frame + n.frames > FRAMES:
            out.append(f"outside the film: {n}")
    out += [f"{b} has no music of its own" for b in BEATS if b not in MUSIC]
    out += _strangers(score) + _repeats(notes) + _brand_room(score) + _shape_of_loudness(score)
    return out


def _shape_of_loudness(score: Score) -> list[str]:
    """No hollow bar lines and no blows, the return of the page is the loudest place and the quiet ones are quiet."""
    out = [f"the music changes by {lu:+.1f} LU around {frame:.0f}" for frame, lu in jumps(score, STEEP)]
    margin, where = payoff(score)
    if margin < PAYOFF:
        out.append(f"10 s around {where:.0f} come within {margin:.1f} LU of the payoff")
    return out + [f"{b} is only {under:.1f} LU under the median" for b, under in quiet(score).items() if under < QUIET[b][0]]


def payoff(score: Score) -> tuple[float, float]:
    """LU between the return of the page and the next loudest 10 s, and the film frame of those."""
    end = BEATS["bld.result"]["to"] if "bld.result" in BEATS else CHAPTERS["build"]["to"]
    top, others, where = peaks(score, 10, PROOF, end)
    return top - others, where


def quiet(score: Score) -> dict[str, float]:
    """How far each beat of QUIET lies under its chapter or the film."""
    spans = {b: (BEATS[b], CHAPTERS.get(QUIET[b][1], {"from": 0, "to": FRAMES})) for b in QUIET if b in BEATS}
    return {b: median(score, around["from"], around["to"]) - median(score, own["from"], own["to"]) for b, (own, around) in spans.items()}


def _strangers(score: Score) -> list[str]:
    """Notes outside their chord that neither step on within a beat nor resolve downwards."""
    out, slots = [], grid()
    for n in score.notes:
        chord = score.chord_at(n.frame + 1.5)
        if not n.midi or n.midi % 12 in chord.tones:
            continue
        step = [m for m in score.notes if m.part == n.part and m.role == n.role and abs(m.frame - n.frame - n.frames) < LIFT + 1 and 1 <= abs(m.midi - n.midi) <= 2]
        beat = next(s for s in slots if n.frame < s.end).beat
        if not step or n.role == "bed" or n.frames > beat * 1.05:
            out.append(f"stranger {n.part} {name_of(n.midi)} at {n.frame:.0f} over {chord.symbol}")
    return out


def _repeats(notes: list[Note]) -> list[str]:
    out, slots = [], grid()
    beds = [_shape(notes, s, False) for s in slots]
    whole = [_shape(notes, s, True) for s in slots]
    for i, bed in enumerate(beds):
        if bed and bed in beds[max(0, i - 4):i]:
            out.append(f"accompaniment repeats in {slots[i].story}, bar {i + 1}")
    units: dict[tuple, int] = {}
    for i in range(len(slots) - 3):
        if (first := units.setdefault(tuple(whole[i:i + 4]), i)) != i:
            out.append(f"bars {i + 1}-{i + 4} repeat {first + 1}-{first + 4}")
    drums = [tuple(x for x in s if x[0] in DRUM_PARTS) for s in whole]
    out += [f"drum pattern three times at bar {i + 1}" for i in range(2, len(drums)) if drums[i] and drums[i] == drums[i - 1] == drums[i - 2]]
    share = sum(map(bool, drums)) / len(drums)
    return out + ([f"percussion in {share:.0%} of the bars"] if share > PERCUSSION else [])


def _brand_room(score: Score) -> list[str]:
    """Where the picture plays the signature: nothing above F#4, and only what agrees with D major."""
    out = []
    for at in (HINT, SIGNATURE):
        a, b = at - 18, at + 150
        out += [
            f"{n.part} {name_of(n.midi)} at {n.frame:.0f} is in the way of the brand"
            for n in score.notes if n.midi > 66 and n.frame < b and n.frame + n.frames > a
        ]
        out += [f"{c.symbol} under the brand" for c in score.chords if c.start < at + 90 and c.end > at and not {*c.tones} <= {2, 4, 6, 9, 11}]
    return out


if __name__ == "__main__":
    piece = compose()
    write_files(piece)
    drummed = {i for i, s in enumerate(grid()) for n in piece.notes if n.role == "rhythm" and s.start - 0.5 <= n.frame < s.end - 0.5}
    print("\n".join(faults(piece)) or f"{len(piece.notes)} notes, nothing to mark", f"percussion in {len(drummed)} of {len(grid())} bars")
    print(f"payoff {payoff(piece)[0]:.1f} LU above the rest;", ", ".join(f"{b} {u:.1f} LU under" for b, u in quiet(piece).items()))
