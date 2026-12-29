"""The waltz.

Motif:  D5 . G5 | F#5 E5 A5 | B5
Six notes, and the group never plays the sixth. Only the counter bell sounds B5, at 2916.
Two more rules hold until that frame: no root-position G major, and no B5 from any instrument.
"""

import re
from dataclasses import dataclass, replace

from clock import CUES, at

NAMES = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
SHARP = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")


def pitch(name: str) -> int:
    m = re.fullmatch(r"([A-G])(#|b)?(\d)", name)
    if not m:
        raise ValueError(name)
    return 12 * (int(m[3]) + 1) + NAMES[m[1]] + {"#": 1, "b": -1, None: 0}[m[2]]


def name_of(midi: int) -> str:
    return f"{SHARP[midi % 12]}{midi // 12 - 1}"


@dataclass(frozen=True)
class Note:
    part: str
    midi: int
    frame: float
    frames: float
    v: float
    exact: bool = False
    dynamics: tuple[tuple[float, float], ...] = ()  # bowed notes: (frame after the start, velocity)
    attack: float = 0.12
    release: float = 0.35


# (bar, beat, symbol, chord tones). The bar list is also what the harmony check reads.
CHORDS = (
    (1, 1, "C (night)", "C E G"),
    (2, 1, "Cmaj7", "C E G B"),
    (2, 3, "Am9", "A C E G B"),
    (4, 1, "Em7", "E G B D"),
    (5, 1, "Cmaj7(#11)", "C E B F# A"),
    (6, 1, "Am7", "A C E G"),
    (7, 1, "Am11", "A C E G B D"),
    (8, 1, "Bm7", "B D F# A"),
    (9, 1, "Cmaj9", "C E G B D"),
    (10, 1, "D6/9", "D F# A B E"),
    (11, 1, "Em7(11)", "E G B D A"),
    (12, 1, "Cmaj9", "C E G B D"),
    (13, 1, "Am7", "A C E G"),
    (14, 1, "D7", "D F# A C"),
    (15, 1, "Bm7", "B D F# A"),
    (16, 1, "C#m7b5", "C# E G B"),
    (17, 1, "F#m7b5/C", "F# A C E"),
    (18, 1, "Bm7b5", "B D F A"),
    (18, 3, "Em/B", "E G B D"),
    (19, 1, "B7sus4", "B E F# A D"),
    (20, 1, "Em7(9,11)", "E G B D F# A"),
    (21, 1, "(open, A held)", "A D E F# G"),
    (25, 1, "Am11", "A C E G D"),
    (26, 1, "G/B", "G B D"),
    (26, 3, "C6(#11)", "C E A F#"),
    (27, 1 + 30 / 36, "D7", "D F# A C"),
    (28, 1, "G", "G B D"),
    (29, 1, "D/F#", "D F# A"),
    (30, 1, "Em7", "E G B D"),
    (31, 1, "G/D", "G B D"),
    (32, 1, "Cmaj9", "C E G B D"),
    (33, 1, "Em7", "E G B D"),
    (34, 1, "D(add9)", "D F# A E"),
    (35, 1, "G/B", "G B D"),
    (35, 2.5, "Am7", "A C E G"),
    (36, 1, "G", "G B D"),
    (36, 2.5, "D/F#", "D F# A"),
    (37, 1, "Em7", "E G B D"),
    (38, 1, "C6(#11)", "C E A F#"),
    (38, 3, "D7", "D F# A C"),
    (39, 1, "G", "G B D"),
    (40, 1, "C/G", "C E G"),
    (41, 1, "G (third in the bell)", "G B D"),
)


class Pen:
    def __init__(self) -> None:
        self.notes: list[Note] = []

    def hit(self, part: str, names: str, frame: float, frames: float, v: float, exact: bool = False) -> None:
        for n in names.split():
            self.notes.append(Note(part, pitch(n), frame, frames, v, exact))

    def run(self, part: str, names: str, frame: float, step: float, frames: float, v: float, to: float | None = None, exact: bool = False) -> None:
        """Single notes, evenly spaced, moving from velocity v to `to`. '.' is a rest. Only the first is exact."""
        seq = names.split()
        for i, n in enumerate(seq):
            if n != ".":
                level = v + ((to if to is not None else v) - v) * i / max(1, len(seq) - 1)
                self.notes.append(Note(part, pitch(n), frame + i * step, frames, level, exact and i == 0))

    def bow(self, part: str, names: str, frame: float, end: float, *levels: float, attack: float = 0.35, release: float = 0.45, exact: bool = False) -> None:
        span = end - frame
        k = max(1, len(levels) - 1)
        shape = tuple((span * i / k, v) for i, v in enumerate(levels))
        for n in names.split():
            self.notes.append(Note(part, pitch(n), frame, span, max(levels), exact, shape, attack, release))


def waltz(p: Pen, bar: int, bass: str, two: str, three: str, v: float, wood: float = 0.0, viola: str = "pizz_viola") -> None:
    """Oom, pah, pah: the second beat is the lightest and a hair early, as a small group leans."""
    p.hit("bass", bass, at(bar), 62, v * 1.12, exact=True)
    p.hit(viola, two, at(bar, 2) - 0.25, 30, v * 0.74)
    p.hit("pizz_violin", three, at(bar, 3), 28, v * 0.82)
    if wood:
        p.hit("wood", "D6", at(bar, 2), 8, wood * 0.8)
        p.hit("wood", "D6", at(bar, 3), 8, wood)


def night(p: Pen) -> None:
    # Two low chords under one note: B is the seventh of the first and the ninth of the second.
    p.bow("cello", "C3 G3", 44, 178, 0.03, 0.14, 0.13, attack=1.1, release=0.5)
    p.bow("viola", "E4", 100, 178, 0.05, 0.13, attack=0.9, release=0.5)
    p.bow("cello", "A2 E3", CUES["ding2"] - 2, 300, 0.12, 0.13, 0.03, attack=0.45, release=0.8)
    p.bow("viola", "C4 G4", CUES["ding2"] - 2, 292, 0.11, 0.12, 0.03, attack=0.5, release=0.8)


def alone(p: Pen) -> None:
    """Bars 4 to 6: the motif, five notes of six, by a lone felt piano."""
    p.hit("piano", "E2", at(4), 104, 0.27, exact=True)
    p.hit("piano", "D5", at(4), 70, 0.40, exact=True)
    p.hit("piano", "B2", at(4) + 9, 95, 0.20)
    p.hit("piano", "G3 B3", at(4, 2), 60, 0.19)
    p.hit("piano", "G5", at(4, 3), 34, 0.43)
    p.hit("piano", "C3", at(5), 104, 0.27)
    p.hit("piano", "F#5", at(5), 34, 0.41)
    p.hit("piano", "E3 B3", at(5, 2), 60, 0.18)
    p.hit("piano", "E5", at(5, 2), 34, 0.36)
    p.hit("piano", "A5", at(5, 3), 104, 0.40, exact=True)
    p.hit("piano", "A2 E3", at(6), 100, 0.24)
    p.hit("piano", "C4 G4", at(6, 2), 66, 0.18)
    p.hit("piano", "E4", at(6, 3), 34, 0.16)


def sunrise(p: Pen) -> None:
    """Bars 7 to 10: the bass climbs A, B, C; the piece docks on C and the waltz starts."""
    p.bow("cello", "A2 E3", at(7), at(8), 0.10, 0.20, attack=0.9)
    p.bow("viola", "C4", at(7), at(8), 0.10, 0.20, attack=0.9)
    p.bow("violin", "E4", at(7, 2), at(8), 0.06, 0.18, attack=0.8)
    p.bow("cello", "B2 F#3", at(8), at(9) - 3, 0.20, 0.36, attack=0.4)
    p.bow("viola", "D4", at(8), at(9) - 3, 0.20, 0.36, attack=0.4)
    p.bow("violin", "A4", at(8), at(9) - 3, 0.18, 0.38, attack=0.4)
    p.run("harp", "A3 E4 A4 C5 E5 G5", at(7), 18, 60, 0.22, 0.30)
    p.run("harp", "B3 F#4 A4 D5 F#5 A5", at(8), 18, 52, 0.30, 0.42)
    p.hit("piano", "A2", at(7), 100, 0.24)
    p.hit("piano", "B2", at(8), 100, 0.28)

    p.hit("bass", "C2", at(9), 80, 0.60, exact=True)
    p.hit("pizz_viola", "E4 B4", at(9, 2), 30, 0.32)
    p.hit("pizz_viola", "E4 G4", at(9, 3), 28, 0.34)
    p.bow("cello", "C3 G3", at(9), at(10), 0.40, 0.30, attack=0.18)
    p.bow("viola", "E4", at(9), at(10), 0.36, 0.28, attack=0.18)
    p.bow("violin", "D5", at(9), at(9, 3), 0.36, 0.40, attack=0.20, release=0.22)
    p.bow("violin", "G5", at(9, 3), at(10), 0.42, 0.40, attack=0.14, release=0.22)
    p.hit("piano", "D4 D5", at(9), 64, 0.42, exact=True)
    p.hit("harp", "G4", CUES["titleConnect"], 40, 0.30, exact=True)
    p.hit("piano", "G5", at(9, 3), 34, 0.44)
    p.hit("bass", "D2", at(10), 80, 0.50)
    p.hit("pizz_viola", "F#4 A4", at(10, 2), 30, 0.30)
    p.hit("pizz_viola", "F#4 A4", at(10, 3), 28, 0.28)
    p.bow("cello", "D3 A3", at(10), at(11) - 6, 0.30, 0.12, attack=0.2, release=0.6)
    p.bow("viola", "F#4", at(10), at(11) - 6, 0.28, 0.10, attack=0.2, release=0.6)
    p.bow("violin", "F#5", at(10), at(10, 2), 0.38, attack=0.14, release=0.2)
    p.bow("violin", "E5", at(10, 2), at(10, 3), 0.34, attack=0.14, release=0.2)
    p.bow("violin", "A5", at(10, 3), at(11), 0.34, 0.16, attack=0.16, release=0.7)
    p.hit("piano", "F#5", at(10), 34, 0.42)
    p.hit("piano", "E5", at(10, 2), 34, 0.38)
    p.hit("piano", "A5", at(10, 3), 70, 0.40)
    p.run("harp", "D4 A4 D5", CUES["pushThrough"], 18, 40, 0.28, 0.30, exact=True)


def clockwork(p: Pen) -> None:
    """Bars 11 to 16: plucked, dry and light. Every tool call asks, and gets its own answer."""
    waltz(p, 11, "E2", "G3 D4", "B3 D4", 0.40, 0.30)
    # search: a quick look along the shelf
    p.hit("pizz_violin", "D5", CUES["callSearch"], 20, 0.44, exact=True)
    p.run("pizz_violin", "G4 A4 B4 D5", CUES["searchResults"], 12, 16, 0.40, 0.50, exact=True)

    waltz(p, 12, "C2", "G3 E4", "E4", 0.40, 0.30)
    p.hit("pizz_violin", "E5", at(12), 26, 0.43)
    p.hit("glock", "E6", at(12), 60, 0.20)
    p.hit("pizz_violin", "D5", at(12, 2.5), 18, 0.36)
    p.hit("pizz_violin", "G4", at(12, 3), 26, 0.38)

    waltz(p, 13, "A1", "C4 E4", "C4 E4", 0.40, 0.30)
    # read: a page opened by the harp
    p.hit("pizz_violin", "A4", CUES["callRead"], 16, 0.44, exact=True)
    p.run("harp", "C4 E4 G4 C5 E5 G5", CUES["fileOpen"], 9, 70, 0.30, 0.32, exact=True)

    waltz(p, 14, "D2", "A3 C4", "F#4 A4", 0.38, 0.30)
    # references: one note, found in four places
    p.hit("pizz_violin", "F#5", CUES["callRefs"], 16, 0.42, exact=True)
    p.hit("pizz_violin", "D5", CUES["refsResults"], 18, 0.50, exact=True)
    p.hit("pizz_cello", "D4", at(14, 2), 18, 0.46)
    p.hit("glock", "D6", at(14, 2.5), 50, 0.20)
    p.hit("harp", "D5", at(14, 3), 34, 0.34)
    p.hit("pizz_violin", "C5", at(14, 3.5), 14, 0.38)

    waltz(p, 15, "B1", "F#3 D4", "A3 D4", 0.40, 0.32)
    # test: it starts to run, and climbs
    p.hit("pizz_violin", "B4", CUES["callTest"], 18, 0.44, exact=True)
    p.run("marimba", "D4 F#4 A4 D5 F#4 A4", CUES["testRun"], 9, 16, 0.32, 0.42, exact=True)

    # and fails: the two rings of the bell again, 72 frames apart, on wood
    p.hit("bass", "C#2", at(16), 70, 0.46, exact=True)
    p.hit("marimba", "B4", CUES["testFail"], 60, 0.52, exact=True)
    p.hit("pizz_viola", "G3 E4", at(16), 34, 0.36)
    p.hit("pizz_cello", "E3", at(16, 2), 30, 0.28)
    p.hit("marimba", "B4", CUES["testFail"] + CUES["ding2"] - CUES["ding1"], 60, 0.42)
    p.hit("piano", "C#3 G3", at(16), 96, 0.24)
    p.bow("cello", "C#3", at(16, 2), at(17), 0.06, 0.18, attack=0.8, release=0.3)


def stamps(p: Pen) -> None:
    """Bars 17 to 19: C#, C, B in the bass; E is stamped, then F, the one note outside the key."""
    p.hit("bass", "C2", at(17), 90, 0.42)
    p.bow("cello", "C3 F#3", at(17), at(18), 0.20, 0.30, attack=0.35, release=0.25)
    p.bow("viola", "A3", at(17), at(18), 0.18, 0.28, attack=0.4, release=0.25)
    p.hit("marimba", "E4", CUES["stamp1"], 60, 0.42, exact=True)
    p.hit("piano", "E3", CUES["stamp1"], 60, 0.28, exact=True)
    p.hit("bass", "B1", at(18), 90, 0.44)
    p.bow("cello", "B2 F3", at(18), at(18, 3), 0.30, 0.22, attack=0.2, release=0.3)
    p.bow("viola", "A3 D4", at(18), at(18, 3), 0.28, 0.20, attack=0.25, release=0.3)
    p.hit("marimba", "F4", CUES["stamp2"], 60, 0.48, exact=True)
    p.hit("piano", "F3", CUES["stamp2"], 60, 0.30, exact=True)
    # the finding: F gives way to E, and the chord waits
    p.bow("cello", "B2 E3", at(18, 3), at(19), 0.22, 0.24, attack=0.3)
    p.bow("viola", "G3 D4", at(18, 3), at(19), 0.20, 0.24, attack=0.3)
    p.hit("piano", "G4", CUES["foundReply"], 34, 0.28, exact=True)
    p.bow("cello", "B2 F#3", at(19), at(20) - 4, 0.26, 0.30, 0.20, attack=0.3)
    p.bow("viola", "A3 E4", at(19), at(20) - 4, 0.26, 0.30, 0.20, attack=0.3)
    p.hit("bass", "B1", at(19), 96, 0.36)
    p.hit("piano", "A4", at(19), 50, 0.28)
    p.hit("piano", "D5", CUES["foundReplyEnd"], 50, 0.30, exact=True)


def falling(p: Pen) -> None:
    """Bar 20: the motif returns, hurries with the token, and stops one note short. A5 stays in the air."""
    p.hit("bass", "E2", at(20), 60, 0.48)
    p.hit("piano", "D5 D4", at(20), 46, 0.40)
    p.hit("pizz_viola", "G3 D4", at(20, 2) - 0.25, 20, 0.32)
    p.hit("wood", "D6", at(20, 2), 8, 0.26)
    p.hit("pizz_violin", "G4", CUES["callEdit"], 16, 0.42, exact=True)
    for i, (melody, inner) in enumerate((("G5", "B3 D4"), ("F#5", "B3 D4"), ("E5", "B3 D4"), ("D5", "B3 D4"), ("E5", "B3 D4"))):
        frame = CUES["tokenFall"] + 12 * i
        p.hit("pizz_violin", melody, frame, 12, 0.42 + 0.02 * i, exact=i == 0)
        p.hit("pizz_viola", inner, frame, 10, 0.24 + 0.015 * i)
        if i % 2 == 0:
            p.hit("pizz_cello", "E3", frame, 12, 0.32 + 0.01 * i)
    p.bow("viola", "G3 D4", at(20), CUES["freeze"], 0.20, 0.36, attack=0.35, release=0.05, exact=True)
    p.bow("cello", "E3", at(20), CUES["freeze"], 0.22, 0.38, attack=0.35, release=0.05, exact=True)


def waiting(p: Pen) -> None:
    """Bars 21 to 24: one violin on the unfinished note, and a scale so slow that it asks for permission."""
    hold = CUES["tokenFall"] + 24
    p.bow("solo", "A5", hold, CUES["allow"] + 4, 0.25, 0.25, attack=0.5, release=0.9)
    p.hit("piano", "D4", CUES["waitNote"], 70, 0.27, exact=True)
    p.hit("piano", "E4", CUES["pageIn"], 90, 0.25, exact=True)
    p.hit("harp", "F#4", at(23), 70, 0.22)
    p.hit("piano", "D3", at(23), 100, 0.18)
    p.hit("piano", "G4", CUES["cursorIn"], 34, 0.24, exact=True)
    p.hit("harp", "A4", at(24), 90, 0.22)
    p.hit("piano", "D5", CUES["cursorOnAllow"], 34, 0.25, exact=True)


def allowed(p: Pen) -> None:
    """Bars 25 to 27: the bass climbs A, B, C, D, one step for each thing that goes right.

    The test turns green on the fifth note of the motif, over the dominant. Then only the held chord and a falling token.
    """
    start, turn, climb, green, ring = CUES["allow"], at(26), CUES["retestRun"], CUES["retestPass"], CUES["dingOnce"]
    chords = (
        (start, turn, "A2 E3", "C4 G4", (0.18, 0.20)),
        (turn, climb, "B2 G3", "D4", (0.25, 0.28)),
        (climb, green, "C3 A3", "E4", (0.28, 0.31)),
        (green, ring - 7, "D3 A3", "F#4 C4", (0.29, 0.25, 0.31)),
    )
    for a, b, cello, viola, levels in chords:
        last = a == green
        for part, names in (("cello", cello), ("viola", viola)):
            p.bow(part, names, a, b, *levels, attack=0.22 if last else 0.32, release=0.16 if last else 0.3)
    p.bow("violin", "D5", start, turn, 0.14, 0.21, attack=0.5, release=0.23)
    p.bow("violin", "G5", turn, climb, 0.27, 0.30, attack=0.2, release=0.20)
    p.bow("violin", "F#5", climb, at(27), 0.30, 0.32, attack=0.16, release=0.2)
    p.bow("violin", "E5", at(27), green, 0.30, 0.32, attack=0.16, release=0.2)
    p.bow("violin", "A5", green, ring - 7, 0.32, 0.26, 0.33, attack=0.16, release=0.13)
    for frame, name, length, v in ((start, "A1", 60, 0.24), (turn, "B1", 60, 0.33), (climb, "C2", 58, 0.36), (green, "D2", 66, 0.36)):
        p.hit("bass", name, frame, length, v, exact=frame == green)
    p.hit("piano", "D5", start, 90, 0.26, exact=True)
    # the edit lands: three notes that sit down
    p.run("harp", "G4 E5 C5", CUES["diffLand"], 9, 40, 0.27, 0.24, exact=True)
    p.hit("pizz_cello", "A2", CUES["diffLand"] + 18, 24, 0.24)
    p.hit("piano", "G5", turn, 60, 0.36)
    p.run("harp", "B3 D4 G4", turn + 18, 18, 16, 0.25)
    p.hit("pizz_violin", "D5", CUES["callRetest"], 11, 0.34, exact=True)
    p.run("marimba", "C4 E4 A4 C5 E4 A4 C5", climb, 9, 14, 0.27, 0.38, exact=True)
    p.hit("piano", "F#5", climb, 34, 0.36)
    p.hit("piano", "E5", at(27), 28, 0.36)
    # the test turns green
    p.hit("piano", "D4 A4 A5", green, 70, 0.30, exact=True)
    p.run("harp", "D4 F#4 A4 D5", green, 3, 60, 0.27, 0.30, exact=True)
    p.hit("glock", "D6", green, 60, 0.18, exact=True)
    p.hit("harp", "D3", at(27, 3), 30, 0.23)


def once(p: Pen) -> None:
    """Bars 28 to 31. The bell gives the third of G; everyone else leaves that octave free for it."""
    g = CUES["dingOnce"]
    p.hit("bass", "G1", g, 92, 0.52, exact=True)
    p.bow("arco", "G1", g, at(29), 0.44, 0.36, attack=0.12, release=0.4)
    p.bow("cello", "G2 D3", g, at(29), 0.40, 0.46, 0.42, attack=0.22, release=0.35, exact=True)
    p.bow("viola", "B3 G4", g, at(29), 0.38, 0.46, 0.42, attack=0.22, release=0.35, exact=True)
    p.bow("violin", "D5", g, at(28, 3), 0.36, 0.44, attack=0.22, release=0.25, exact=True)
    p.hit("piano", "G2 D3 B3 G4", g, 100, 0.29, exact=True)
    p.run("harp", "G2 D3 G3 B3 D4 G4 B4 D5 G5", g, 3, 90, 0.20, 0.25, exact=True)
    p.hit("harp", "D5", CUES["titleOnce"] + 18, 50, 0.32)
    p.hit("pizz_viola", "B3 D4", at(28, 2) - 0.25, 30, 0.38)
    p.hit("pizz_viola", "B3 D4", at(28, 3), 28, 0.40)
    p.hit("wood", "D6", at(28, 2), 8, 0.30)
    p.hit("wood", "D6", at(28, 3), 8, 0.36)

    # the answer to the motif, coming down by step
    melody = (
        ("D6", at(28, 3), at(29), 0.46), ("A5", at(29), at(29, 3), 0.56), ("F#5", at(29, 3), at(30), 0.50),
        ("G5", at(30), at(30, 3), 0.54), ("D5", at(30, 3), at(31), 0.46),
        ("B4", at(31), at(31, 2), 0.46), ("D5", at(31, 2), at(31, 3), 0.48), ("G5", at(31, 3), at(32), 0.52),
    )
    for n, a, b, v in melody:
        p.bow("violin", n, a, b, v * 0.92, v, v * 0.9, attack=0.13, release=0.22)
        p.hit("piano", n, a, b - a - 2, v * 0.80)
        if a != at(28, 3):
            p.hit("piano", name_of(pitch(n) - 12), a, b - a - 2, v * 0.62)

    support = (
        (29, "F#1", "D3 A3", "F#4 D4", "A3 D4", "D4 F#4"),
        (30, "E2", "E3 B3", "G4 D4", "G3 B3", "B3 E4"),
        (31, "D2", "D3 G3", "B3 G4", "G3 B3", "B3 D4"),
    )
    for bar, bass, cello, viola, two, three in support:
        waltz(p, bar, bass, two, three, 0.50, 0.36)
        p.bow("arco", bass, at(bar), at(bar + 1), 0.34, 0.30, attack=0.2, release=0.35)
        p.bow("cello", cello, at(bar), at(bar + 1), 0.42, 0.38, attack=0.2, release=0.3)
        p.bow("viola", viola, at(bar), at(bar + 1), 0.38, 0.34, attack=0.2, release=0.3)
    p.run("harp", "D4 F#4 A4 D5 A4 F#4", at(29), 18, 34, 0.32)
    p.hit("harp", "G4", at(30), 34, 0.32)
    p.run("harp", "B4 D5 G5 D5 B4", CUES["commitPlan"], 18, 34, 0.32, exact=True)
    p.run("harp", "G4 B4 D5 G5 D5 B4", at(31), 18, 34, 0.34)
    p.run("glock", "D6 G6", at(31, 3), 18, 60, 0.18)
    p.hit("piano", "D2 D3", CUES["commitDone"], 90, 0.36, exact=True)


def clients(p: Pen) -> None:
    """Bars 32 to 34: three arrivals, one to a bar: G, B, D, each with more people in it."""
    p.hit("marimba", "G4 G5", CUES["client1"], 60, 0.50, exact=True)
    p.hit("harp", "B3 B4", CUES["client2"], 80, 0.40, exact=True)
    p.hit("pizz_violin", "B4", CUES["client2"], 40, 0.46, exact=True)
    p.hit("marimba", "D5 D4", CUES["client3"], 60, 0.48, exact=True)
    p.hit("glock", "D6", CUES["client3"], 90, 0.30, exact=True)
    p.hit("piano", "D3 A3 D4 D5", CUES["client3"], 90, 0.36, exact=True)
    for cue, name in (("client1", "C2"), ("client2", "E2"), ("client3", "D2")):
        p.hit("bass", name, CUES[cue], 80, 0.56, exact=True)
    voices = (
        (32, "C2", "C3 G3", "E4 B3", 0.36), (33, "E2", "E3 B3", "G4 D4", 0.40), (34, "D2", "D3 A3", "F#4 D4", 0.44),
    )
    for bar, arco, cello, viola, v in voices:
        end, fall = (at(bar + 1), 1.05) if bar < 34 else (at(35) - 4, 0.66)
        p.bow("arco", arco, at(bar), end, v * 0.88, v * 0.88 * fall, attack=0.25, release=0.35)
        p.bow("cello", cello, at(bar), end, v, v * fall, attack=0.22, release=0.3)
        p.bow("viola", viola, at(bar), end, v, v * fall, attack=0.22, release=0.3)
    p.bow("violin", "E5", at(32), at(33), 0.42, 0.46, attack=0.2, release=0.25)
    p.bow("violin", "G5", at(33), at(34), 0.46, 0.50, attack=0.2, release=0.25)
    p.bow("violin", "F#5", at(34), at(34, 3), 0.54, 0.47, attack=0.16, release=0.25)
    p.bow("violin", "E5", at(34, 3), at(35) - 3, 0.42, 0.34, attack=0.16, release=0.25)
    for bar, beat, names in (
        (32, 2, "G3 E4"), (32, 3, "G3 D4"), (33, 2, "B3 E4"), (33, 3, "B3 D4"), (34, 2, "A3 F#4"), (34, 3, "A3 D4"),
    ):
        p.hit("pizz_viola", names, at(bar, beat), 28, 0.38)
        p.hit("wood", "D6", at(bar, beat), 8, 0.32)
    p.run("harp", "E4 G4 . E5 G4", at(32) + 18, 18, 34, 0.26)
    p.run("harp", "G4 D5 E5 G5 D5", at(33) + 18, 18, 34, 0.27)
    p.run("harp", "A4 F#4 A4 D5", at(34) + 18, 18, 34, 0.28)


def homes(p: Pen) -> None:
    """Bars 35 and 36: four steps down, a beat and a half each, then nobody breathes."""
    steps = (
        ("home1", "D5", "B1", "D3 G3", "B3", 0.44), ("home2", "C5", "A1", "E3", "G3 C4", 0.42),
        ("home3", "B4", "G1", "D3", "G3 B3", 0.40), ("home4", "A4", "F#1", "D3", "F#3 A3", 0.38),
    )
    for i, (cue, top, bass, cello, viola, v) in enumerate(steps):
        frame = CUES[cue]
        end = frame + (54 if i < 3 else 22)
        p.hit("bass", bass, frame, 44 if i < 3 else 24, v * 1.15, exact=True)
        p.hit("piano", top, frame, 48 if i < 3 else 26, v, exact=True)
        p.hit("pizz_violin", top, frame, 30, v, exact=True)
        p.hit("harp", name_of(pitch(top) - 12), frame, 40 if i < 3 else 24, v * 0.8, exact=True)
        p.bow("cello", cello, frame, end, v * 0.72, v * 0.64, attack=0.16, release=0.22)
        p.bow("viola", viola, frame, end, v * 0.68, v * 0.60, attack=0.16, release=0.22)
        if i < 3:
            p.hit("pizz_viola", viola, frame + 18, 16, v * 0.62)


def home_again(p: Pen) -> None:
    """Bars 37 and 38: the lone piano says the motif as it did in the night; now the others join."""
    p.hit("piano", "E2", at(37), 104, 0.30, exact=True)
    p.hit("piano", "D5", at(37), 70, 0.44, exact=True)
    p.hit("piano", "B2", at(37) + 9, 95, 0.22)
    p.hit("piano", "G3 B3", at(37, 2), 60, 0.21)
    p.hit("piano", "G5", at(37, 3), 34, 0.46)
    p.bow("cello", "E3 B3", at(37, 2), at(38), 0.08, 0.20, attack=0.9, release=0.3)
    p.bow("cello", "C3 A3", at(38), at(38, 3), 0.22, 0.32, attack=0.25, release=0.3)
    p.bow("viola", "E4", at(38), at(38, 3), 0.20, 0.32, attack=0.3, release=0.3)
    p.bow("cello", "D3 A3", at(38, 3), at(39) - 3, 0.32, 0.42, attack=0.2, release=0.25)
    p.bow("viola", "F#4 C4", at(38, 3), at(39) - 3, 0.32, 0.42, attack=0.2, release=0.25)
    p.bow("violin", "F#5", at(38), at(38, 2), 0.26, 0.30, attack=0.2, release=0.2)
    p.bow("violin", "E5", at(38, 2), at(38, 3), 0.30, 0.34, attack=0.16, release=0.2)
    p.bow("violin", "A5", at(38, 3), at(39) - 2, 0.36, 0.44, attack=0.16, release=0.22)
    p.hit("piano", "C3", at(38), 68, 0.32)
    p.hit("piano", "F#5", at(38), 34, 0.44)
    p.hit("piano", "E5", at(38, 2), 34, 0.42)
    p.hit("piano", "A5 A4", at(38, 3), 34, 0.46)
    p.run("harp", "E4 A4 C5 E4", at(38), 18, 34, 0.26, 0.32)
    p.run("harp", "F#4 C5", at(38, 3), 18, 34, 0.34, 0.36)
    p.hit("bass", "C2", at(38), 64, 0.40)
    p.hit("bass", "D2", at(38, 3), 34, 0.46)


def cadence(p: Pen) -> None:
    """Bars 39 to 42: the group closes on G without its third above the stave; the bell has the last word."""
    g = CUES["finalDock"]
    p.hit("bass", "G1", g, 100, 0.60, exact=True)
    p.bow("arco", "G1", g, at(41), 0.36, 0.26, attack=0.16, release=0.9)
    p.bow("cello", "G2 D3", g, at(40), 0.46, 0.34, attack=0.12, release=0.5, exact=True)
    p.bow("viola", "B3 D4", g, at(40), 0.44, 0.32, attack=0.12, release=0.5, exact=True)
    p.bow("violin", "G5", g, at(40), 0.44, 0.30, attack=0.12, release=0.5, exact=True)
    p.hit("piano", "G2 D3 B3 G4 G5", g, 104, 0.40, exact=True)
    p.run("harp", "G2 D3 G3 B3 D4 G4 D5", g, 3.5, 100, 0.32, 0.35, exact=True)
    p.run("harp", "G5 D5", CUES["flat"], 18, 50, 0.34, 0.28, exact=True)
    p.bow("cello", "G2 E3", at(40), at(41), 0.30, 0.22, attack=0.4, release=0.8)
    p.bow("viola", "C4 G4", at(40), at(41), 0.28, 0.18, attack=0.4, release=0.8)
    p.hit("bass", "G1", at(40), 100, 0.34)
    p.run("harp", "C5 E5 G5", CUES["wordmark"], 18, 80, 0.30, 0.26, exact=True)
    p.hit("glock", "G6", CUES["titlePiece"], 90, 0.15, exact=True)
    p.hit("piano", "G4", at(40, 3), 40, 0.24)
    p.bow("cello", "G2 D3", at(41), at(42) + 6, 0.20, 0.12, 0.03, attack=0.4, release=1.2)
    p.bow("viola", "G3 D4", at(41), at(42) + 6, 0.18, 0.10, 0.03, attack=0.4, release=1.2)
    p.hit("piano", "G2 D3", at(41), 150, 0.24, exact=True)
    p.hit("harp", "D4", CUES["titleFree"], 120, 0.20, exact=True)


# The last bars before `homes` are held back a little: the bell is an arrival, not a shock.
EASED = (CUES["dingOnce"], CUES["home1"], 0.915)  # 1.5 dB
RINGING = {"piano", "harp", "bass", "marimba", "pizz_violin", "pizz_viola", "pizz_cello", "glock"}
CHANGES = [(at(bar, beat), {NAMES[t[0]] + t.count("#") for t in tones.split()}) for bar, beat, _, tones in CHORDS]


def damped(n: Note) -> Note:
    """A player damps a string that does not belong to the next harmony."""
    if n.part not in RINGING:
        return n
    for frame, tones in CHANGES:
        if n.frame + 3 < frame < n.frame + n.frames and n.midi % 12 not in tones:
            return replace(n, frames=frame - n.frame)
    return n


def eased(n: Note) -> Note:
    first, last, k = EASED
    if not first <= n.frame < last:
        return n
    return replace(n, v=n.v * k, dynamics=tuple((f, v * k) for f, v in n.dynamics))


def compose() -> list[Note]:
    p = Pen()
    for part in (night, alone, sunrise, clockwork, stamps, falling, waiting, allowed, once, clients, homes, home_again, cadence):
        part(p)
    return sorted((damped(eased(n)) for n in p.notes), key=lambda n: (n.frame, n.part, n.midi))
