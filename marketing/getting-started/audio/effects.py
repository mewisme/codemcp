"""The effects: small contacts and short tuned figures for the events of the picture.

Tuned figures take their notes from the chord of the moment and keep clear of the notes of the music.
`python effects.py --fixture` writes a plausible event list for work on the sound without the film.
"""

import json
import sys
from collections import Counter
from collections.abc import Callable, Iterable, Iterator
from itertools import product

import foley
import numpy as np
from common import BEATS, BRAND, BUILD, CHAPTERS, FPS, FRAMES, LENGTH, SOUNDS_FILE, SR, Array, Chord, Score, highpass, lowpass
from fader import FALL_MIN, RANGE, Fader, add, joined, let_go
from foley import Rng, layers, peak1

FIXTURE = BUILD / "sounds.fixture.json"
SEED = 1207

Event = dict
Figure = tuple[int, ...]

# Peak in dBFS, for music at about -16 LUFS. With the music at hand, `fader.py` moves it within a small range.
LEVEL = {
    "click": -25, "key": -26, "toggle": -24.5, "tick": -32, "open": -29, "send": -26, "request": -23.5, "allow": -24,
    "deny": -24, "connect": -21, "auth": -22.5, "success": -19, "error": -24, "move": -34, "turn": -28, "brand": -19,
    "edit": -27, "refresh": -25, "join": -21,
}
KINDS = tuple(LEVEL)
HINT_LEVEL = -24
BRAND_ONSETS = (0.0, 0.30, 0.60, 1.05)
LOW_CUT = 28.0  # Hz, the same as for the music
# Never dropped, whatever is near them. Most important first, like the lists below.
PROTECTED = ("brand", "join", "deny", "allow", "request", "auth", "success", "refresh", "connect", "error")
FIGURES = ("send", "edit", "open")  # dropped when a protected event or a more important figure is too close
IMPORTANCE = (*PROTECTED, *FIGURES, "turn", "click", "toggle", "move", "tick", "key")
# Smallest distance in frames between neighbours of a group.
SPACING = {"key": 4, "tick": 15, "click": 8, "toggle": 8, "move": 45, "turn": 120}
TONAL_SPACING = 24
BUSIEST = 12  # events in any second

# Seconds each figure is held, and the middle of its register in MIDI.
RING = {
    "open": 0.8, "send": 0.35, "request": 0.9, "allow": 1.1, "deny": 0.6, "connect": 1.2, "auth": 1.2,
    "success": 1.3, "error": 0.45, "turn": 1.6, "brand": 3.0,
    "edit": 0.35, "refresh": 1.2, "join": 2.0,
}
CENTRE = {
    "open": 74, "send": 80, "request": 79, "allow": 70, "deny": 50, "connect": 77, "auth": 79, "success": 80,
    "error": 64, "turn": 47, "edit": 74, "refresh": 76,
}
# Seconds from the event to its tuned note.
LATE = {"edit": 0.21, "refresh": 0.35}
# Seconds until the last note of a figure has spoken. It is not damped before.
SPOKEN = {
    "open": 0.12, "send": 0.20, "request": 0.30, "allow": 0.32, "deny": 0.18, "connect": 0.32, "auth": 0.27,
    "success": 0.38, "error": 0.30, "turn": 0.25, "brand": 0.75, "edit": 0.30, "refresh": 0.48, "join": 0.25,
}
JOIN = (69, 74)  # A4 on the left, D5 on the right
PAN = {"click": 0.08, "key": -0.08, "tick": 0.0, "request": 0.12, "send": 0.12, "error": -0.08}


# --- the event list ----------------------------------------------------------------------------------


def load() -> list[Event]:
    if not SOUNDS_FILE.exists():
        return []
    events = json.loads(SOUNDS_FILE.read_text("utf8"))
    unknown = {e["kind"] for e in events} - set(KINDS)
    if unknown:
        raise ValueError(f"unknown sound kinds in {SOUNDS_FILE}: {sorted(unknown)}")
    return _ordered({"at": e["at"], "kind": e["kind"]} for e in events if 0 <= e["at"] < FRAMES)


def _ordered(events: Iterable[Event]) -> list[Event]:
    return sorted(events, key=lambda e: (e["at"], KINDS.index(e["kind"])))


def _fits(at: float, times: list[float]) -> bool:
    """True when no window of one second holds more than BUSIEST events once `at` is added."""
    near = sorted([at, *(t for t in times if abs(t - at) < FPS)])
    return all(b - a >= FPS for a, b in zip(near, near[BUSIEST:]))


def thinned(events: list[Event]) -> tuple[list[Event], list[Event]]:
    """(the events that sound, the events that do not, each of these with a "why").

    Only a repetition of the very same event is ever taken from the protected kinds; the lesser ones make room.
    """
    lost: list[Event] = []

    def drop(e: Event, why: str) -> None:
        lost.append({**e, "why": why})

    def spaced(candidates: Iterable[Event], frames: float, near: list[Event]) -> list[Event]:
        """Those that are `frames` away from `near` and from each other, the first one first."""
        kept: list[Event] = []
        for e in candidates:
            rival = next((k for k in (*near, *kept) if abs(e["at"] - k["at"]) < frames), None)
            if rival:
                drop(e, f"{abs(e['at'] - rival['at'])} frames from {rival['kind']} at {rival['at']}")
            else:
                kept.append(e)
        return kept

    unique: dict[tuple[float, str], Event] = {}
    for e in _ordered(events):
        if (e["at"], e["kind"]) in unique:
            drop(e, "listed twice")
        else:
            unique[e["at"], e["kind"]] = e
    by_kind = {kind: [e for e in unique.values() if e["kind"] == kind] for kind in KINDS}

    kept = [e for kind in PROTECTED for e in by_kind[kind]]
    # These bring a click of their own.
    clicked = [e for e in kept if e["kind"] in ("allow", "deny", "refresh")]
    clicks = []
    for e in by_kind["click"]:
        own = next((c for c in clicked if abs(e["at"] - c["at"]) <= 3), None)
        if own:
            drop(e, f"{own['kind']} at {own['at']} has its own click")
        else:
            clicks.append(e)
    kept += spaced((e for kind in FIGURES for e in by_kind[kind]), TONAL_SPACING, kept)
    kept += spaced(_ordered([*clicks, *by_kind["toggle"]]), SPACING["click"], [])
    for kind in ("turn", "move", "tick", "key"):
        kept += spaced(by_kind[kind], SPACING[kind], [])

    # Every other key comes last, so that a crowded second thins fast typing evenly instead of cutting a hole in it.
    keys = {id(e): i % 2 for i, e in enumerate(k for k in kept if k["kind"] == "key")}
    kept.sort(key=lambda e: (IMPORTANCE.index(e["kind"]), keys.get(id(e), 0), e["at"]))
    out: list[Event] = []
    times: list[float] = []
    for e in kept:
        if e["kind"] in PROTECTED or _fits(e["at"], times):
            out.append(e)
            times.append(e["at"])
        else:
            drop(e, f"more than {BUSIEST} events in one second")
    return _ordered(out), _ordered(lost)


def scheduled() -> list[Event]:
    return thinned(load())[0]


def dropped() -> list[Event]:
    """Events of the film that do not sound: {"at", "kind", "why"}."""
    return thinned(load())[1]


# --- choosing notes ----------------------------------------------------------------------------------


def _third(chord: Chord) -> int:
    """The pitch class that colours the chord: its third, or the suspended tone in its place."""
    root = chord.tones[0]
    return next((t for t in chord.tones if (t - root) % 12 in (3, 4)), chord.tones[1])


def _fifth(chord: Chord) -> int:
    root = chord.tones[0]
    return next((t for k in (7, 6, 8) for t in chord.tones if (t - root) % 12 == k), chord.tones[-1])


def _figures(kind: str, chord: Chord) -> Iterator[Figure]:
    """Every figure of a kind on a chord, in the order in which its notes sound."""

    def pool(lo: int, hi: int) -> list[int]:
        return [m for m in range(lo, hi + 1) if m % 12 in {t % 12 for t in chord.tones}]

    root, third, fifth = chord.tones[0] % 12, _third(chord) % 12, _fifth(chord) % 12
    match kind:
        case "open":
            yield from ((m,) for m in pool(67, 81))
        case "send":
            yield from ((a, b) for a in pool(72, 86) for b in pool(72, 86) if 2 <= b - a <= 5)
        case "request":
            yield from ((a, b) for a in pool(72, 86) for b in pool(72, 86) if b - a in (5, 7))
        case "allow":
            yield from (
                (a, b) for a in pool(60, 79) if a % 12 == third
                for b in pool(60, 79) if b % 12 in (root, fifth) and 2 <= abs(a - b) <= 7
            )
            # For a moment in which no pair is clean.
            yield from ((m,) for m in pool(60, 79))
        case "deny":
            yield from ((m,) for m in pool(45, 57) if m % 12 in (root, fifth))
        case "connect":
            yield from ((a, b) for a in pool(67, 79) for b in pool(72, 88) if b - a in (7, 12))
        case "auth":
            tones = pool(72, 86)
            yield from (t for t in zip(tones, tones[1:], tones[2:]) if min(t[1] - t[0], t[2] - t[1]) >= 2)
        case "success":
            tones = pool(72, 88)
            yield from (
                (a, b, c) for a in tones for b in tones for c in tones
                if c % 12 in (third, fifth) and 2 <= b - a <= 7 and 2 <= c - b <= 7 and c - a <= 12
            )
            # For a moment in which no three are clean, or the music already plays the first.
            yield from ((a, c) for a in tones for c in tones if c % 12 in (third, fifth) and 3 <= c - a <= 9)
        case "edit":
            yield from ((m,) for m in pool(64, 81))
        case "refresh":
            yield from ((m,) for m in pool(69, 83))
        case "error":
            yield from ((a, b) for a in pool(57, 74) for b in pool(57, 74) if 2 <= a - b <= 4)
        case "turn":
            yield from ((m, m + (fifth - root) % 12) for m in range(38, 50) if m % 12 == root)
            # For a bass line that rubs against one of the two.
            yield from ((m,) for m in range(38, 55) if m % 12 in (root, fifth))


class Ear:
    """Knows which pitches sound when: the music, and the figures chosen so far."""

    def __init__(self, score: Score, fader: Fader | None) -> None:
        self.score = score
        self.fader = fader
        pitched = [n for n in score.notes if n.role != "rhythm"]
        self.midi = np.array([n.midi for n in pitched])
        self.start = np.array([n.frame for n in pitched])
        self.end = np.array([n.frame + n.frames + n.release * FPS / 2 for n in pitched])
        self.figures: list[tuple[float, float, Figure]] = []

    def add(self, at: float, seconds: float, figure: Figure) -> None:
        self.figures.append((at, at + seconds * FPS, figure))

    def sounding(self, at: float, seconds: float) -> Array:
        end = at + seconds * FPS
        music = self.midi[(self.start < end) & (self.end > at)]
        own = [m for a, b, figure in self.figures if a < end and b > at for m in figure]
        return np.concatenate([music, np.array(own, dtype=int)])

    def choose(self, kind: str, at: float, index: int) -> tuple[Figure, float]:
        """A figure without a semitone against anything sounding, and how long it may ring.

        A figure that cannot be clean for its whole ring, because the harmony moves on, is damped earlier.
        Its first note is one that the music is not playing, when there is one: a doubled note is not heard as new.
        The bright figures also start where the music is quietest, because recorded notes ring on after the score.
        """
        taken = set(self.sounding(at, 0.15).tolist())
        chord = self.score.chord_at(at)
        options = sorted(_figures(kind, chord), key=lambda f: (abs(np.mean(f) - CENTRE[kind]), f))
        bright = CENTRE[kind] > 72
        fresh = [f for f in options if f[0] not in taken]
        # A bright figure would rather be short than start on a doubled note.
        for pool, share in product((fresh, options) if bright else (options,), (1.0, 0.65, 0.4)):
            seconds = RING[kind] * share
            others = self.sounding(at, seconds)
            clash = {f: sum(int(np.isin(np.abs(others - m), (1, 13)).sum()) for m in f) for f in pool}
            clean = [f for f in pool if clash[f] == 0]
            if clean:
                fullest = max(map(len, clean))
                clean = [f for f in clean if len(f) == fullest]
                clean = [f for f in clean if f[0] not in taken] or clean
                if self.fader and bright:
                    level = {m: self.fader.masking(at, m) for m in {f[0] for f in clean}}
                    clean = [f for f in clean if level[f[0]] <= min(level.values()) + 2]
                clean = clean[:4]
                break
        figure = clean[index % len(clean)] if clean else min(options, key=clash.__getitem__)
        self.add(at, seconds, figure)
        return figure, seconds


# --- tuned sounds ------------------------------------------------------------------------------------


def tone(part: str, midi: int, seconds: float, v: float, bright: float = 0.4, turn: int = 0) -> Array:
    """One note, damped after `seconds` so that it does not ring into the next chord."""
    if part in ("pulse", "lead"):
        from synth import note
    else:
        from sampler import note
    x = np.array(note(part, midi, seconds, v, bright=bright, turn=turn)[: round((seconds + 0.5) * SR)], np.float32)
    held = round(seconds * SR)
    if len(x) > held:
        x[held:] *= np.exp(-np.arange(len(x) - held, dtype=np.float32) / (0.1 * SR))[:, None]
    x[-240:] *= np.linspace(1, 0, 240, dtype=np.float32)[:, None]
    return x


def _muted(midi: int, seconds: float, v: float, turn: int) -> Array:
    """A piano note with a hand on the string."""
    x = lowpass(tone("piano", midi, seconds, v, 0.12, turn), max(700.0, 3.2 * 440 * 2 ** ((midi - 69) / 12)))
    return x * np.exp(-np.arange(len(x), dtype=np.float32) / (0.28 * SR))[:, None]


def _row(notes: Figure, step: float, ring: float, make: Callable[[int, int, float], Array], last: float = 1.0) -> Array:
    """Notes `step` seconds apart that all end together, peak 1. `last` is the gain of the final one."""
    end = len(notes) - 1
    return peak1(layers(*(
        (k * step, last if k == end else 1.0, make(k, m, max(ring - k * step, 0.12))) for k, m in enumerate(notes)
    )))


def _open(f: Figure, ring: float, i: int, r: Rng) -> Array:
    part = ("piano", "vibes")[i % 2]
    return layers((0, 0.4, foley.felt(r)), (0.01, 0.8, peak1(tone(part, f[0], ring, 0.35, 0.75, i))))


def _send(f: Figure, ring: float, i: int, r: Rng) -> Array:
    def make(k: int, m: int, s: float) -> Array:
        return layers((0, 1.0, tone("vibes", m, s, 0.35, 0.8, i + k)), (0, 0.6, tone("piano", m, s, 0.35, 0.8, i + k)))

    row = _row(f, r.uniform(0.075, 0.095), ring, make, 0.75)
    return layers((0, 0.4, foley.tick(r)), (0.005, 1.0, row))


def _request(f: Figure, ring: float, i: int, r: Rng) -> Array:
    def make(k: int, m: int, s: float) -> Array:
        x = tone("vibes", m, s, 0.4, 0.75, i + k)
        # Every other request has the synth beneath the bars, for the same words in another voice.
        return layers((0, 1.0, x), (0, 0.6, tone("pulse", m, s, 0.35, 0.6, i + k))) if i % 2 else x

    return _row(f, r.uniform(0.15, 0.18), ring, make, 0.9)


def _allow(f: Figure, ring: float, i: int, r: Rng) -> Array:
    def make(k: int, m: int, s: float) -> Array:
        return layers((0, 1.0, tone("piano", m, s, 0.42, 0.5, i + k)), (0, 0.6, tone("vibes", m, s, 0.35, 0.45, i + k)))

    return layers((0, 0.6, foley.click(r)), (0.045, 1.0, _row(f, r.uniform(0.13, 0.16), ring, make)))


def _deny(f: Figure, ring: float, i: int, r: Rng) -> Array:
    return layers((0, 0.6, foley.click(r)), (0.045, 1.0, peak1(_muted(f[0], ring, 0.45, i))))


def _connect(f: Figure, ring: float, i: int, r: Rng) -> Array:
    step = r.uniform(0.17, 0.20)
    voices = ("piano", "vibes") if i % 2 == 0 else ("vibes", "piano")
    row = _row(f, step, ring, lambda k, m, s: tone(voices[k], m, s, 0.42, 0.75, i))
    return layers((0, 1.0, row), (step, 0.4, foley.latch(r)))


def _auth(f: Figure, ring: float, i: int, r: Rng) -> Array:
    low, middle, high = f
    order = ((low, middle, high), (middle, low, high), (low, high, middle))[i % 3]
    part = ("vibes", "piano")[i % 2]
    return _row(order, r.uniform(0.055, 0.075), ring, lambda k, m, s: tone(part, m, s, 0.4, 0.75, i + k))


def _success(f: Figure, ring: float, i: int, r: Rng) -> Array:
    def make(k: int, m: int, s: float) -> Array:
        return layers((0, 1.0, tone("vibes", m, s, 0.42, 0.75, i + k)), (0, 0.7, tone("piano", m, s, 0.38, 0.75, i + k)))

    # The first note leads: later ones add to what still rings, and would push it down when the figure is levelled.
    return _row(f, r.uniform(0.105, 0.125), ring, lambda k, m, s: peak1(make(k, m, s)) * (1.0, 0.7, 0.7)[k])


def _error(f: Figure, ring: float, i: int, r: Rng) -> Array:
    return _row(f, r.uniform(0.16, 0.19), ring, lambda k, m, s: _muted(m, s, 0.42, i + k), 0.85)


def _turn(f: Figure, ring: float, i: int, r: Rng) -> Array:
    row = _row(f, r.uniform(0.05, 0.09), ring, lambda k, m, s: tone("piano", m, s, 0.32, 0.35, i + k), 0.7)
    return layers((0, 1.0, row), (0, 0.16, foley.paper(r.uniform(0.45, 0.6), r, 220, 1200)))


def _brand(whole: bool) -> Array:
    """The signature. Without its last note it stays open."""
    onsets = BRAND_ONSETS[: 4 if whole else 3]
    end = onsets[-1] + (3.0 if whole else 1.8)
    parts = []
    for k, (at, m) in enumerate(zip(onsets, BRAND)):
        v = (0.46, 0.42, 0.42, 0.47)[k]
        # The bars ring over one another, the piano hands each note to the next.
        hold = (end if k == len(onsets) - 1 else onsets[k + 1] + 0.25) - at
        parts += [(at, 1.0, tone("vibes", m, end - at, v, 0.45, k)), (at, 0.75, tone("piano", m - 12, hold, v, 0.3, k))]
    parts.append((0.0, 0.35, tone("lead", BRAND[3 if whole else 2] - 12, end - 0.4, 0.4, 0.2)))
    return layers(*parts)


def _edit(f: Figure, ring: float, i: int, r: Rng) -> Array:
    """Paper touched two or three times, then the change sits: a small wooden bar."""
    late = LATE["edit"]
    times = (0.0, 0.10) if i % 3 == 1 else (0.0, 0.065, 0.135)
    taps = [(t + (r.uniform(-0.008, 0.008) if t else 0.0), r.uniform(0.60, 0.80), foley.tick(r)) for t in times]
    return layers(*taps, (late, 1.0, foley.bar(f[0], ring, r)))


def _refresh(f: Figure, ring: float, i: int, r: Rng) -> Array:
    """A click, a leaf turned from one side to the other, and the page is back."""
    late = LATE["refresh"]
    leaf = foley.drawn_in(foley.paper(0.30, r, 420, 2300), -0.35, 0.35, 0.28)
    back = layers((0, 1.0, tone("vibes", f[0], ring, 0.42, 0.7, i)), (0, 0.7, tone("piano", f[0], ring, 0.38, 0.6, i)))
    return layers((0, 0.5, foley.click(r)), (0.03, 0.13, leaf), (late, 1.0, peak1(back)))


def _join(r: Rng) -> Array:
    """The two halves of the mark: a touch and a note from either side, which meet in the middle and hold."""
    gap = r.uniform(0.070, 0.080)
    ring = RING["join"]
    parts = []
    for k, (at, midi, side) in enumerate(((0.0, JOIN[0], -0.4), (gap, JOIN[1], 0.4))):
        touch = layers((0, 0.6, foley.felt(r)), (0, 0.5, foley.latch(r)))
        note = layers((0, 1.0, tone("vibes", midi, ring - at, 0.42, 0.6, k)), (0, 0.8, tone("piano", midi, ring - at, 0.40, 0.5, k)))
        parts += [(at, 0.30, foley.drawn_in(touch, side, side, 0)), (at, 0.8, foley.drawn_in(peak1(note), side, 0, 0.35))]
    return layers(*parts, (gap + 0.085, 0.22, foley.latch(r)))


TUNED: dict[str, Callable[[Figure, float, int, Rng], Array]] = {
    "open": _open, "send": _send, "request": _request, "allow": _allow, "deny": _deny, "connect": _connect,
    "auth": _auth, "success": _success, "error": _error, "turn": _turn,
    "edit": _edit, "refresh": _refresh,
}


# --- the bus -----------------------------------------------------------------------------------------


def _untuned(kind: str, r: Rng) -> tuple[Array, float]:
    """A contact and its deviation from the level of its kind in dB."""
    match kind:
        case "click":
            return foley.click(r), r.uniform(-1.2, 0.4)
        case "toggle":
            return foley.toggle(r), r.uniform(-0.8, 0.4)
        case "tick":
            return foley.tick(r), r.uniform(-1.8, 0.6)
        case "move":
            return foley.paper(r.uniform(0.30, 0.45), r), r.uniform(-1.0, 0.5)
        case "key":
            space = r.random() < 0.16
            return foley.key(r, space), float(np.clip(r.normal(-1.2, 1.7), -5, 1.5)) + 1.5 * space
    raise ValueError(kind)


def _tiredness(events: list[Event]) -> dict[float, float]:
    """Frame of a key: dB. After a second of steady typing the ear has understood, so the keys step back by 3 dB."""
    out: dict[float, float] = {}
    begin = previous = float("-inf")
    for at in (e["at"] for e in events if e["kind"] == "key"):
        if at - previous > FPS / 2:
            begin = at
        previous = at
        out[at] = -3 * float(np.clip((at - begin) / FPS - 1, 0, 1))
    return out


def _seated(x: Array, tonal: bool, pan: float) -> Array:
    """In the room and at its place, peak 1."""
    left, right = np.cos((pan + 1) * np.pi / 4), np.sin((pan + 1) * np.pi / 4)
    return peak1(highpass(foley.in_room(x, tonal), LOW_CUT) * np.array([left, right], np.float32))


def render(score: Score, music: Array | None = None) -> Array:
    """All effects. `music` is the levelled music they have to be heard in; without it they stay at LEVEL."""
    bus = np.zeros((LENGTH, 2), np.float32)
    events = scheduled()
    tired = _tiredness(events)
    fader = None if music is None else Fader(music)
    ear = Ear(score, fader)
    # Contacts wait for the gains of their neighbours. Figures are long, few and far apart, and go straight to the bus.
    waiting: dict[str, list[tuple[float, Array, float, float]]] = {}
    # The signature and the join have fixed notes, so every other figure has to know them first.
    for e in events:
        if e["kind"] == "brand":
            whole = e["at"] >= CHAPTERS["close"]["from"]
            notes = BRAND if whole else BRAND[:3]
            ear.add(e["at"], 4.05 if whole else 2.4, (*notes, *(m - 12 for m in notes)))
        elif e["kind"] == "join":
            ear.add(e["at"], RING["join"], JOIN)

    starts = np.array([e["at"] for e in events])
    seen: Counter[str] = Counter()
    for e in events:
        at, kind = e["at"], e["kind"]
        i = seen[kind]
        seen[kind] += 1
        r = np.random.default_rng([SEED, KINDS.index(kind), i])
        level, offset, onsets = LEVEL[kind], 0.0, (0.0,)
        if kind == "brand":
            whole = at >= CHAPTERS["close"]["from"]
            x, level = _brand(whole), LEVEL["brand"] if whole else HINT_LEVEL
            onsets = BRAND_ONSETS[: 4 if whole else 3]
        elif kind == "join":
            x = _join(r)
        elif kind in TUNED:
            late = LATE.get(kind, 0.0)
            figure, ring = ear.choose(kind, at + late * FPS, i)
            x = TUNED[kind](figure, ring, i, r)
            onsets = (0.0, late) if late else onsets
        else:
            x, offset = _untuned(kind, r)
        if kind == "key":
            offset += tired[at]
            at += r.uniform(-0.8, 0.8)  # the picture knows whole frames, hands do not
        tonal = kind in ("brand", "join") or kind in TUNED
        pan = 0.0 if kind in ("brand", "join", "turn", "refresh") else PAN.get(kind, 0.0) + (-1) ** i * r.uniform(0.02, 0.14)
        x = _seated(x, tonal, pan)
        ranged = "hint" if kind == "brand" and not whole else kind
        gain = fader.gain(ranged, x, at, level, onsets) if fader else 0.0
        if tonal:
            if not (kind == "brand" and whole):
                # The next event that comes when this figure has been said.
                later = starts[starts >= at + (SPOKEN[kind] + FALL_MIN) * FPS]
                if len(later):
                    let_go(x, (later[0] - at) / FPS, SPOKEN[kind])
            add(bus, x, at, level + gain)
        else:
            waiting.setdefault(kind, []).append((at, x, offset, gain))
    for kind, contacts in waiting.items():
        gains = joined(kind, [c[0] for c in contacts], [c[3] for c in contacts])
        for (at, x, offset, _), gain in zip(contacts, gains):
            add(bus, x, at, LEVEL[kind] + min(gain + offset, RANGE[kind][2]))
    return bus


# --- the fixture -------------------------------------------------------------------------------------

TYPED = (
    ("why.ask", 0.15, 0.62), ("why.loop", 0.04, 0.12), ("why.loop", 0.80, 0.90), ("act.install", 0.28, 0.42),
    ("cl.ask", 0.32, 0.62), ("bld.ask", 0.08, 0.62), ("gpt.ask", 0.15, 0.48),
)
# Beat, share of the beat, seconds after that, and kind: where the picture keeps an exact time.
TIMED = (
    ("intro.mark", 0, 0.95, "join"), ("intro.mark", 0, 1.70, "brand"), ("bld.refresh", 0.35, 0.8, "success"),
    ("end.line", 0, 0.95, "join"), ("end.line", 0, 1.45, "brand"),
)
# Beat: share of the beat and kind. A beat that the film no longer has is skipped, here and above.
STORY: dict[str, tuple[tuple[float, str], ...]] = {
    "why.ask": ((0.72, "send"),),
    "why.loop": ((0.15, "send"), (0.30, "click"), (0.40, "move"), (0.50, "click"), (0.64, "error"), (0.92, "send")),
    "why.connect": ((0.20, "move"), (0.60, "tick")),
    "why.tease": ((0.25, "click"), (0.60, "tick")),
    "trip.out": ((0.20, "send"), (0.45, "tick"), (0.70, "connect")),
    "trip.read": ((0.35, "tick"), (0.70, "tick")),
    "trip.write": ((0.15, "request"), (0.55, "allow"), (0.75, "edit")),
    "trip.back": ((0.50, "success"),),
    "trip.costs": ((0.35, "tick"),),
    "act.install": ((0.15, "click"), (0.60, "click"), (0.85, "tick")),
    "act.trust": ((0.25, "open"), (0.65, "click")),
    "act.click": ((0.20, "click"), (0.45, "open"), (0.75, "click")),
    "act.check": ((0.15, "open"), (0.40, "tick"), (0.70, "success")),
    "act.one": ((0.15, "move"), (0.55, "tick")),
    "act.where": ((0.30, "tick"),),
    "pick.routes": ((0.10, "open"), (0.25, "tick"), (0.40, "tick"), (0.55, "tick"), (0.80, "click")),
    "cl.oauth": ((0.18, "click"), (0.42, "toggle"), (0.64, "click"), (0.84, "click")),
    "cl.url": ((0.40, "click"), (0.55, "tick")),
    "cl.add": ((0.10, "move"), (0.25, "click"), (0.40, "open"), (0.60, "tick"), (0.82, "click")),
    "cl.code": ((0.15, "open"), (0.45, "tick"), (0.75, "click")),
    "cl.scope": ((0.12, "request"), (0.35, "toggle"), (0.55, "allow"), (0.75, "auth")),
    "cl.ask": ((0.15, "toggle"), (0.70, "send"), (0.88, "tick")),
    "cl.proof": ((0.25, "tick"), (0.50, "success")),
    "cl.temp": ((0.35, "tick"),),
    "dec.gates": ((0.20, "tick"), (0.40, "tick"), (0.60, "tick")),
    "dec.modes": ((0.15, "open"), (0.55, "click")),
    "dec.practice": ((0.15, "move"), (0.50, "click"), (0.75, "tick")),
    "dec.read": ((0.30, "tick"), (0.60, "tick")),
    "dec.deny": ((0.15, "request"), (0.60, "deny"), (0.82, "tick")),
    "dec.revise": ((0.08, "send"), (0.28, "request"), (0.62, "allow"), (0.78, "edit")),
    "dec.execute": ((0.15, "request"), (0.60, "allow"), (0.82, "tick")),
    "dec.network": ((0.18, "request"), (0.60, "allow"), (0.82, "tick")),
    "dec.control": ((0.15, "request"), (0.55, "allow"), (0.80, "move")),
    "dec.once": ((0.25, "tick"), (0.60, "toggle")),
    "bld.back": ((0.20, "move"), (0.45, "click"), (0.70, "tick")),
    "bld.grant": ((0.15, "click"), (0.35, "open"), (0.50, "toggle"), (0.62, "toggle"), (0.85, "auth")),
    "bld.ask": ((0.70, "send"), (0.90, "tick")),
    "bld.filter": ((0.12, "tick"), (0.28, "request"), (0.62, "allow"), (0.78, "edit")),
    "bld.board": ((0.15, "request"), (0.42, "allow"), (0.52, "edit"), (0.68, "edit"), (0.85, "tick")),
    "bld.tests": ((0.15, "request"), (0.55, "allow"), (0.75, "edit")),
    "bld.run": ((0.12, "request"), (0.38, "allow"), (0.52, "tick"), (0.60, "tick"), (0.70, "success")),
    "bld.use": ((0.12, "move"), (0.40, "click"), (0.60, "tick")),
    "bld.refresh": ((0.35, "refresh"),),
    "bld.result": ((0.25, "tick"), (0.50, "tick")),
    "bld.explore": ((0.40, "tick"),),
    "gpt.plan": ((0.30, "click"), (0.65, "tick")),
    "gpt.platform": ((0.12, "open"), (0.40, "click"), (0.65, "click"), (0.85, "tick")),
    "gpt.codemcp": ((0.12, "move"), (0.35, "click"), (0.55, "click"), (0.80, "connect")),
    "gpt.add": ((0.15, "open"), (0.40, "click"), (0.60, "click"), (0.82, "auth")),
    "gpt.ask": ((0.58, "send"), (0.82, "success")),
    "cf.quick": ((0.20, "click"), (0.45, "click"), (0.70, "connect")),
    "cf.oauth": ((0.35, "tick"),),
    "cf.named": ((0.12, "open"), (0.45, "click"), (0.75, "toggle")),
    "cf.dash": ((0.10, "move"), (0.45, "click"), (0.75, "tick")),
    "cf.check": ((0.20, "toggle"), (0.45, "connect"), (0.62, "send"), (0.85, "success")),
    "br.local": ((0.35, "toggle"), (0.70, "click")),
    "br.create": ((0.15, "open"), (0.40, "click"), (0.62, "toggle"), (0.82, "click")),
    "br.once": ((0.20, "tick"), (0.45, "click"), (0.75, "tick")),
    "br.check": ((0.35, "success"), (0.75, "click")),
    "rec.fail": ((0.20, "error"), (0.45, "open"), (0.70, "click"), (0.88, "tick")),
    "rec.revoke": ((0.30, "click"), (0.65, "tick")),
    "rec.stop": ((0.35, "toggle"), (0.65, "tick")),
    "end.board": ((0.20, "move"),),
}


def fixture() -> list[Event]:
    rng = np.random.default_rng(SEED)

    def at(beat: str, share: float) -> int:
        b = BEATS[beat]
        return round(b["from"] + share * (b["to"] - b["from"]))

    events = [{"at": at(beat, share), "kind": kind} for beat, items in STORY.items() if beat in BEATS for share, kind in items]
    events += [{"at": round(at(beat, share) + s * FPS), "kind": kind} for beat, share, s, kind in TIMED if beat in BEATS]
    events += [{"at": c["from"] + 14, "kind": "turn"} for name, c in CHAPTERS.items() if name not in ("intro", "why")]
    for beat, start, end in TYPED:
        if beat not in BEATS:
            continue
        frame = at(beat, start)
        while frame < at(beat, end):
            events.append({"at": frame, "kind": "key"})
            frame += int(rng.choice((6, 7, 7, 8, 9, 13)))
    return _ordered(events)


def _counts(events: list[Event]) -> str:
    found = Counter(e["kind"] for e in events)
    return f"{len(events)}: " + ", ".join(f"{k} {found[k]}" for k in KINDS if found[k])


if __name__ == "__main__":
    if sys.argv[1:] == ["--fixture"]:
        events = fixture()
        FIXTURE.write_text(json.dumps(events, indent=1) + "\n", "utf8", newline="\n")
        print(f"{FIXTURE.name} {_counts(events)}")
        print(f"after limits {_counts(thinned(events)[0])}")
    else:
        print(f"{SOUNDS_FILE} {_counts(scheduled())}")
        for e in dropped():
            print(f"  without {e['kind']} at {e['at']}: {e['why']}")
