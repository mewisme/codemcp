"""The written music, bar by bar, keyed by the story beat it belongs to. `score.py` explains the theme and plays it.

Lines are 'pitch:beats' tokens, '-' rests, 'A4:1~3' moves on after 1 beat but rings for 3, '+' stacks notes.
A line starting with 'th' is theme, with 'an' answer; anything else is accompaniment.
Pulse, harp and pizz may be figures instead: a lowest note and 16 steps; the digits count up through the tones of
the chord that fit the bar.
`drop` 1 goes first when a section is a bar short, `extra` 1 comes first when it is a bar long; a bar with
`join` must follow the one before it.
"""

from dataclasses import dataclass, field


@dataclass(frozen=True)
class Bar:
    chord: str  # one symbol, or two that share the bar
    pad: str = ""  # voicing; two separated by '|' share the bar
    sub: str = ""
    lh: str = ""  # piano accompaniment
    piano: str = ""
    harp: str = ""
    vibes: str = ""
    lead: str = ""
    viola: str = ""
    cello: str = ""
    pizz: str = ""
    pulse: str = ""
    drums: str = ""
    key: str = ""
    drop: int = 0
    extra: int = 0
    join: bool = False


@dataclass(frozen=True)
class Section:
    key: str
    v: tuple[float, float]
    bright: tuple[float, float]
    bars: list[Bar] = field(default_factory=list)


# Percussion, 16 steps: g ghost, x played, X leaned on. k kick, b brush, s shaker, r rim.
DRUMS = {
    # going round: the desk of why.loop
    "go1": "r:..x..g..x...g...",
    "go2": "r:..x...x..g..x...",
    "go3": "r:...g..x...x...g.",
    "go4": "r:..x..g....x..x..",
    # shaker alone
    "sh1": "s:..x...g...x..gx.",
    "sh2": "s:g...x..gx...g...",
    "sh3": "s:..g.x...g..x..g.",
    "sh4": "s:....x..g..x...x.",
    "sh5": "s:..x..gx.....g.x.",
    # kick and brush
    "kb1": "k:x......g..x.....;b:....x.......x..g",
    "kb2": "k:x.....x.........;b:....x..g....x...",
    "kb3": "k:x..g......x.....;b:....x.....g.x...",
    "kb4": "k:x.........x..g..;b:....g.......x...",
    # everything, softly
    "all1": "k:x......g..x.....;b:....x.......x...;s:..x...g...x..gx.",
    "all2": "k:x.....x...g.....;b:....x..g....x..g;s:..g.x.....x.g.x.",
    "all3": "k:x..g......x.....;b:....x.......x.g.;s:..x..gx...g.x...",
    "all4": "k:x.......x..g....;b:....x.....g.x...;s:..g...x.g...x.g.",
    "all5": "k:x.....g.x.......;b:....x..g....x...;s:....x.g...x..gx.",
    # rim, thinking
    "ri1": "r:......x.....g...",
    "ri2": "r:...g......x.....",
    "ri3": "r:......g..x......",
    # kick and rim, walking
    "kr1": "k:x.........g.....;r:......x.....x...",
    "kr2": "k:x.......g.......;r:....g.....x...g.",
    "kr3": "k:x.....g.........;r:......x..g..x...",
    "kr4": "k:x...............;r:...g..x.....x..g",
}

B = Bar

MUSIC: dict[str, Section] = {
    # --- intro, D: two halves meet -------------------------------------------------------------------
    "intro.mark": Section("D", (0.34, 0.34), (0.25, 0.25), [
        B("D5", pad="D3 A3", viola="A3:4", cello="D3:4"),
    ]),
    "intro.link": Section("D", (0.33, 0.33), (0.25, 0.25), [
        B("D5", pad="D3 A3", viola="A3:3", cello="D3:3"),
    ]),
    "intro.meet": Section("D", (0.33, 0.35), (0.4, 0.42), [  # nothing high while the hint of the signature rings
        B("Dadd9", pad="D3 A3 E4", sub="D2:4", viola="F#4:4", harp="A3:.5~3 D4:.5~3 E4:3"),
        B("Dadd9/F#", pad="F#2 D3 A3 E4", sub="F#1:4", viola="D4:4", pizz="D3 ..0..1..2.1.3...", harp="-:1.5 A3:.5 D4:.5 E4:.5 F#4:1"),
        B("Gadd9", extra=1, pad="G2 D3 A3 B3", sub="G1:4", viola="D4:4", pizz="D3 0..2..1..3......", harp="-:2.5 B3:.5 D4:1"),
    ]),
    "intro.meet.link": Section("D", (0.35, 0.35), (0.36, 0.36), [
        B("Bm7", pad="D3 F#3 A3", sub="B1:3", viola="D4:3", harp="B3:1 D4:1 F#4:1"),
    ]),
    # --- why, D and B minor: the question -------------------------------------------------------------
    "why.ask": Section("D", (0.33, 0.335), (0.32, 0.32), [
        B("Dadd9", pad="D3 A3", lh="D2:2 A3:2", viola="D4:4", piano="th F#4:1.5 E4:.5 A4:2"),
        B("G69", join=True, pad="D3 A3", lh="G2:2 D3:2", piano="th B4:1 A4:1 E4:2"),
        B("Bm7", extra=1, pad="D3 A3", lh="B1:2 F#3:2", piano="an -:1 F#4:1 D5:2"),
        B("Em9", extra=2, pad="D3 B3", lh="E2:2 G3:2", piano="an G4:1.5 F#4:.5 D4:2"),
        B("A9sus4", extra=3, pad="E3 B3", lh="A1:2 E3:2", piano="an -:1 D4:1 B4:2"),
    ]),
    "why.loop": Section("D", (0.36, 0.38), (0.32, 0.42), [  # round and round, never there
        B("Bm7", lh="B1:4", pizz="F#3 0..1..2.0..1..3.", pulse="D4 ....1.....2.....", drums="go1"),
        B("Gmaj7", lh="G2:2.5 D3:1.5", pizz="G3 0..2..1.0..2..3.", pulse="B3 ..1...0...2...1.", drums="go2"),
        B("Em9", drop=1, lh="E2:4", pizz="E3 0..1..3.0.2...1.", pulse="B4 ......1.....0...", piano="an -:2.5 F#4:.5 G4:1", drums="go3"),
        B("A7sus4", extra=1, lh="A1:1.5 E3:2.5", pizz="D3 1..2..0.1..3..2.", pulse="G4 ..0.....1.0.....", piano="an -:2 D4:1 E4:1", drums="go4"),
        B("Bm9", extra=2, lh="B1:2 F#3:2", pizz="D3 0.2..1..0..3..1.", pulse="A4 ....0...1.....0.", piano="an C#5:1 A4:1 F#4:2", drums="go2"),
        B("Gadd9", extra=3, lh="G2:4", pizz="D3 0..3.1..2..1..0.", pulse="D4 ..0..1....2.....", drums="go3"),
        B("F#m7", lh="F#2:2 C#3:2", pizz="F#3 0..3..2.0..1...2", pulse="A3 ..0.1...2.......", piano="an -:1 A4:1 E4:2", drums="go1"),
    ]),
    "why.connect": Section("D", (0.365, 0.375), (0.4, 0.52), [  # a door
        B("Gadd9", pad="G2 D3 B3", sub="G1:4", harp="A3 0.1.2.3.4.3.5...", piano="an -:2 B4:1 D5:1"),
        B("Dadd9/F#", pad="F#2 D3 A3 E4", sub="F#1:4", harp="A3 5.4.3...2...1...", piano="an A4:3"),
        B("Em7", extra=1, pad="E3 G3 D4", sub="E2:4", harp="B3 0.2.1.3.4...2...", piano="an B4:2 G4:2"),
        B("Bm7", extra=2, pad="D3 F#3 B3", sub="B1:4", harp="D4 0...2.1.3...4...", piano="an -:1 F#4:1 A4:2"),
    ]),
    "why.tease": Section("D", (0.37, 0.38), (0.52, 0.6), [  # the summit from far away
        B("Dadd9", pad="D3 A3 E4", sub="D2:4", lead="th F#5:1.5 E5:.5 A5:2", cello="D3:2 A3:2", harp="F#4 ....0.1.2...1...", drums="all1"),
        B("A9sus4", join=True, pad="E3 G3 D4", sub="A1:4", lead="th B5:1 A5:1 E5:2", cello="G3:4", harp="A4 0...1.0.....2...", drums="kb2"),
        B("Gadd9", extra=1, pad="D3 G3 B3", sub="G1:4", viola="A4:2 D4:2", cello="B3:4", harp="D4 0.1.3.2.....1...", drums="sh3"),
        B("Em9", extra=2, pad="E3 G3 F#4", sub="E2:4", viola="B4:4", harp="G4 0.....2...1.....", drums="kb3"),
    ]),
    "why.lets": Section("G", (0.385, 0.385), (0.5, 0.5), [
        B("D9sus4", pad="D3 G3 C4", sub="D2:4", harp="A3 0.1.2.3.4.5.6...", piano="an -:1 E4:1 A4:2", drums="sh1"),
        B("Am7", extra=1, pad="C3 G3 E4", sub="A1:4", harp="G3 0.2.3.1...4.3...", piano="an C5:1.5 A4:.5 G4:2", drums="sh4"),
        B("Cadd9", extra=2, pad="C3 E3 D4", sub="C2:4", harp="E4 1...0.2...3.....", piano="an -:2 G4:1 E4:1", drums="sh2"),
    ]),
    # --- trip, G: out, a pause, and back --------------------------------------------------------------
    "trip.out": Section("G", (0.355, 0.365), (0.42, 0.5), [
        B("Gadd9", pad="D3 G3 B3", sub="G1:4", harp="G3 0.1.2.3.4.3.5.6.", piano="an -:3 D5:1", drums="sh5"),
        B("Em7", pad="D3 G3 B3", sub="E2:4", harp="B3 0.1.3.2.4...5...", pulse="E4 ........0.1.2.3.", piano="an E5:1 B4:1 G4:2", drums="sh2"),
        B("Cadd9", pad="C3 G3 D4", sub="C2:4", harp="C4 0...1.3.2...4...", pulse="G4 ..1...0...2...1.", piano="an -:1 G4:1 E5:2", drums="kb2"),
        B("G/B", extra=1, pad="D3 G3 D4", sub="B1:4", harp="G3 1.0.2.3...4.3...", pulse="D4 ......1...2.3...", drums="sh4"),
        B("Bm7", extra=2, pad="D3 F#3 A3", sub="B1:4", harp="B3 0.2.1...3.4.2...", piano="an D5:1.5 A4:.5 F#4:2", drums="sh1"),
    ]),
    "trip.read": Section("G", (0.40, 0.40), (0.5, 0.5), [  # quick and light
        B("Am9", drop=1, pad="E3 G3 B3", sub="A1:4", pizz="E3 0.1.2.0.1.3.2.1.", pulse="G4 ..0.1...0.2...1.", drums="kb1"),
        B("G/B", pad="D3 G3 B3", sub="B1:4", pizz="D3 0.2.1.3.0.2.3...", pulse="D4 1...0.2...1.3...", harp="-:3 D5:1", drums="sh3"),
        B("Cadd9", extra=1, pad="E3 G3 D4", sub="C2:4", pizz="E3 1.0.2.1...0.3.2.", pulse="G4 0...1...2.0.....", drums="kb3"),
        B("Am7", extra=2, pad="E3 G3 C4", sub="A1:4", pizz="E3 0.2...1.3.0.1.2.", pulse="C5 ....0...1...0...", drums="sh5"),
    ]),
    "trip.write": Section("G", (0.35, 0.34), (0.42, 0.36), [  # it waits
        B("D9sus4", pad="D3 A3 C4 E4", sub="D2:4", viola="G4:4", harp="-:1 A4:1 C5:2"),
        B("D9sus4", drop=1, pad="D3 A3 C4 E4", sub="D2:4", viola="G4:4", harp="-:2.5 E5:.5 D5:1", drums="ri2"),
        B("D7", pad="D3 A3 C4", sub="D2:4", viola="F#4:4", harp="-:1 D5:1 A4:2", pulse="D4 ........0...1.2."),
        B("D9sus4", extra=1, pad="D3 A3 C4 E4", sub="D2:4", viola="G4:4", harp="-:3 G4:1", drums="ri3"),
        B("Am7/D", extra=2, pad="D3 A3 C4 E4", sub="D2:4", harp="-:1.5 E5:.5 C5:2"),
    ]),
    "trip.back": Section("G", (0.38, 0.39), (0.48, 0.48), [  # the same road, downwards
        B("Gadd9", pad="D3 G3 B3", sub="G1:4", harp="G3 6.5.4.3.2.3.1.0.", piano="an B4:1 A4:1 D5:2", drums="kb2"),
        B("Em9", extra=1, pad="E3 B3 F#4", sub="E2:4", harp="B3 5.4.2.3.1.2.0...", drums="sh2"),
        B("Cadd9", extra=2, pad="E3 G3 D4", sub="C2:4", harp="C4 4.3.2...3.1.0...", piano="an -:2 E5:1 C5:1", drums="sh4"),
        B("Am7", extra=3, pad="E3 G3 C4", sub="A1:4", harp="E4 3...4.2.1...0...", piano="an C5:2 A4:2", drums="sh3"),
    ]),
    "trip.costs": Section("G", (0.38, 0.36), (0.44, 0.4), [
        B("Cadd9", drop=1, pad="E3 G3 D4", sub="C2:4", harp="G3 3...2.1...0.....", piano="an E5:1.5 D5:.5 G4:2"),
        B("D9sus4", pad="D3 G3 C4", sub="D2:4", harp="A3 4...2...1...0...", piano="an A4:4"),
        B("Am7", extra=1, pad="E3 G3 C4", sub="A1:4", harp="E4 3...1.2...0.....", piano="an -:2 C5:1 G4:1"),
        B("Bm7", extra=2, pad="D3 F#3 A3", sub="B1:4", harp="B3 4...3...1.2.....", piano="an D5:2 A4:2"),
    ]),
    # --- activate, G: the theme in full, friendly -----------------------------------------------------
    "act.install": Section("G", (0.35, 0.37), (0.44, 0.48), [
        B("Gadd9", pad="D3 G3 A3", sub="G1:4", piano="th B4:1.5 A4:.5 D5:2", pizz="D3 ....0.2...1.....", drums="kb1"),
        B("C69", join=True, pad="E3 G3 C4", sub="C2:4", piano="th E5:1 D5:1 A4:2", pizz="E3 ..0.1.......2...", drums="kb2"),
        B("Cadd9", extra=1, pad="E3 G3 D4", sub="C2:4", pizz="G3 0...1.3...2.1...", harp="an -:1 E5:1 D5:2", drums="kb3"),
        B("G/B", extra=2, pad="D3 G3 D4", sub="B1:4", pizz="D3 0.1...2...3.....", harp="an B4:1 G4:1 D5:2", drums="sh4"),
        B("Am7", extra=3, pad="E3 G3 C4", sub="A1:4", pizz="C4 0...2.1.....0...", harp="an -:2 C5:1 E5:1", drums="kb4"),
    ]),
    "act.trust": Section("G", (0.365, 0.38), (0.48, 0.5), [
        B("Em7", pad="E3 G3 B3", sub="E2:4", piano="th E5:1.5 D5:.5 B4:1 D5:1", pizz="E3 ....2.0.....1...", drums="kb1"),
        B("Am11", join=True, pad="C3 G3 E4", sub="A1:4", piano="th B4:1 A4:1 D5:2", pizz="G3 ..1...0...3.....", drums="all2"),
        B("Bm7", extra=1, pad="D3 F#3 A3", sub="B1:4", pizz="F#3 0.1...3...2.....", harp="an -:1 F#5:1 D5:2", drums="kb4"),
        B("Am9", extra=2, pad="E3 G3 B3", sub="A1:4", pizz="E3 0...2.3...1.2...", harp="an E5:1.5 B4:.5 G4:2", drums="sh1"),
    ]),
    "act.click": Section("G", (0.38, 0.38), (0.5, 0.48), [
        B("G/B", pad="D3 G3 D4", sub="B1:4", harp="D4 0.2.3.1...4.3...", vibes="an -:2 D5:1 G4:1", drums="kb3"),
        B("Cadd9", drop=1, pad="E3 G3 D4", sub="C2:4", harp="E4 0...1.2...3.1...", vibes="an E5:2 D5:2", drums="sh5"),
        B("D9sus4", pad="D3 G3 C4", sub="D2:4", harp="C4 0.1.3...2...4...", vibes="an C5:1 A4:1 E5:2", drums="kb1"),
        B("Em7", extra=1, pad="D3 G3 B3", sub="E2:4", harp="E4 1.0.2...3.2.....", vibes="an -:1 B4:1 G4:2", drums="sh2"),
        B("Am7", extra=2, pad="C3 G3 E4", sub="A1:4", harp="C4 0.2...1.3...2...", vibes="an A4:1.5 G4:.5 C5:2", drums="kb2"),
    ]),
    "act.check": Section("G", (0.39, 0.41), (0.48, 0.54), [
        B("Em9", drop=1, pad="E3 G3 F#4", sub="E2:4", pulse="B3 0.2.1...3.2...1.", viola="B4:4", drums="kb4"),
        B("Gadd9", pad="D3 G3 B3", sub="G1:4", pulse="D4 0.1.2.3...4.2...", viola="A4:2 B4:2", piano="an D5:2 B4:2", drums="all1"),
        B("Cadd9", extra=1, pad="E3 G3 C4", sub="C2:4", pulse="G4 0...1.0.2...1...", viola="D4:4", drums="kb3"),
        B("Am7", extra=2, pad="C3 G3 E4", sub="A1:4", pulse="E4 1.0...2.1.....0.", viola="C4:2 A4:2", drums="sh3"),
    ]),
    "act.one": Section("G", (0.38, 0.37), (0.48, 0.42), [
        B("Cadd9", pad="E3 G3 D4", sub="C2:4", harp="an E5:1 D5:1 G4:2", pizz="E3 0..1..2.....1...", drums="kb2"),
        B("G/B", drop=1, pad="D3 G3 D4", sub="B1:4", harp="an -:1 B4:1 D5:2", pizz="G3 ..0...2.1......."),
        B("Am7", pad="E3 G3 C4", sub="A1:4", harp="an C5:2 A4:2", pizz="E3 0...1.....2.3...", drums="kb4"),
        B("Em7", extra=1, pad="D3 G3 B3", sub="E2:4", harp="an G4:1.5 B4:.5 E5:2", pizz="B3 0.....1...0.2...", drums="sh4"),
        B("Bm7", extra=2, pad="D3 F#3 A3", sub="B1:4", harp="an -:2 A4:1 D5:1", pizz="D3 0..2....1..3....", drums="kb1"),
    ]),
    "act.where": Section("G", (0.36, 0.35), (0.42, 0.38), [
        B("G9sus4", key="C", pad="D3 F3 C4", sub="G1:4", piano="an -:1 C5:1 A4:2", harp="G3 0.....1...2....."),
        B("Dm7", extra=1, key="C", pad="D3 F3 C4", sub="D2:4", piano="an A4:1 F4:1 D4:2", harp="C4 ....0...2......."),
        B("Fmaj7", extra=2, key="C", pad="C3 F3 E4", sub="F1:4", piano="an -:2 A4:1 C5:1", harp="A3 0...2.....1....."),
    ]),
    # --- pick, C: a page to read ----------------------------------------------------------------------
    "pick.routes": Section("C", (0.315, 0.33), (0.36, 0.46), [
        B("Cadd9", pad="E3 G3 D4", sub="C2:4", harp="an G4:1.5 E4:.5 D5:2", pizz="E3 0...............", lh="C3:4"),
        B("Cadd9", drop=2, pad="E3 G3 D4", sub="C2:4", harp="an -:1 C5:1 G4:2", pizz="G3 ......0...1....."),
        B("Am9", pad="E3 G3 B3", sub="A1:4", lh="-:2 E3:2", harp="an E5:2 B4:2", pizz="C4 ....0.....1....."),
        B("Fmaj9", drop=1, pad="C3 G3 E4", sub="F1:4", harp="an -:1.5 A4:.5 C5:2", pizz="F3 0.......1...2..."),
        B("Fmaj7", pad="C3 A3 E4", sub="F1:4", piano="an -:1 E5:1 C5:2", pizz="A3 0.....1........."),
        B("Dm9", pad="D3 A3 C4", sub="D2:4", harp="an F4:1 A4:1 E5:2", pizz="A3 0.....1.....2..."),
        B("Em7", extra=1, pad="D3 G3 B3", sub="E2:4", harp="an D5:1.5 B4:.5 G4:2", pizz="E3 0...1.......2..."),
        B("Am7", extra=2, pad="C3 G3 E4", sub="A1:4", piano="an C5:2 G4:2", harp="C4 ....0.1...2....."),
        B("C/G", extra=3, pad="C3 E3 C4", sub="G1:4", harp="an -:2 G4:1 E5:1", pizz="G3 0.......2......."),
        B("G9sus4", pad="D3 F3 C4", sub="G1:4", piano="an D5:1 C5:1 A4:2", harp="G3 0.....2...1....."),
    ]),
    # --- claude, C and A minor ------------------------------------------------------------------------
    "cl.oauth": Section("C", (0.37, 0.38), (0.44, 0.48), [
        B("Cadd9", pad="E3 G3 D4", sub="C2:4", pulse="G3 0.1.3...2.4.1...", piano="an -:2 G4:1 E5:1", drums="sh1"),
        B("Am7", drop=1, pad="E3 G3 C4", sub="A1:4", pulse="A3 0.2.1.3...4.2...", piano="an C5:1.5 A4:.5 G4:2", drums="kb2"),
        B("Fmaj7", pad="C3 F3 E4", sub="F1:4", pulse="A3 1.0.2...3...2.1.", piano="an A4:2 C5:2", drums="sh3"),
        B("Em7", extra=1, pad="D3 G3 B3", sub="E2:4", pulse="B3 0...1.3.2...1...", piano="an B4:1 G4:1 D4:2", drums="kb4"),
        B("Dm7", extra=2, pad="D3 F3 C4", sub="D2:4", pulse="A3 0.1...3.2.....1.", piano="an F4:1.5 A4:.5 C5:2", drums="sh4"),
        B("C/G", extra=3, pad="C3 E3 C4", sub="G1:4", pulse="G3 2.1.0.3...1.2...", piano="an -:1 E5:1 C5:2", drums="kb1"),
    ]),
    "cl.url": Section("C", (0.38, 0.38), (0.48, 0.46), [
        B("Dm9", pad="D3 A3 E4", sub="D2:4", harp="F4 0.1.2...3...1...", pizz="D3 ....1.....0.2...", drums="kb3"),
        B("G7sus4", drop=1, pad="D3 G3 C4", sub="G1:4", harp="C4 0...2.1...3.....", pizz="G3 0.1.....2...1...", piano="an -:3 D5:1"),
        B("Cadd9/E", pad="E3 G3 D4", sub="E2:4", harp="G4 1.0...2.1...3...", piano="an E5:1 C5:1 G4:2", drums="kb2"),
        B("Am9", extra=1, pad="E3 G3 B3", sub="A1:4", harp="E4 0.2.1...3...2...", pizz="C4 ..0.....1...0...", drums="sh2"),
        B("Fmaj7", extra=2, pad="C3 F3 A3", sub="F1:4", harp="C4 2...1.0...3.....", piano="an -:1 C5:1 E5:2", drums="kb4"),
    ]),
    "cl.add": Section("C", (0.38, 0.35), (0.46, 0.38), [
        B("Fmaj7", drop=1, pad="C3 A3 E4", sub="F1:4", pulse="C4 0.1.2...1.3.0...", vibes="an -:2 A4:1 C5:1", drums="kb1"),
        B("Dm7", pad="D3 A3 C4", sub="D2:4", pulse="F4 0...1.2...0.1...", vibes="an D5:2 A4:2", drums="sh4"),
        B("Em7", extra=1, pad="D3 G3 B3", sub="E2:4", pulse="B3 0.1...2.3...1...", vibes="an -:1 G4:1 B4:2", drums="kb2"),
        B("F69", extra=2, pad="C3 G3 D4", sub="F1:4", pulse="A3 0...3.1...2.....", vibes="an C5:1.5 A4:.5 G4:2", drums="sh3"),
        B("Cadd9/E", extra=3, pad="E3 G3 D4", sub="E2:4", pulse="G4 ..0...1.2...0...", vibes="an E5:2 G4:2", drums="sh1"),
        B("G7sus4", pad="D3 G3 C4", sub="G1:4", pulse="D4 0.....1...0.....", vibes="an C5:1 D5:1 G4:2"),
    ]),
    "cl.code": Section("Am", (0.30, 0.30), (0.28, 0.26), [  # the same two notes, twice
        B("Asus2", pad="A2 E3 B3", sub="A1:4", piano="an E5:1 B4:3"),
        B("Asus2", join=True, pad="A2 E3 B3", sub="A1:2.5 A1:1.5", harp="an E5:1 B4:3"),
        B("Asus2", extra=1, pad="A2 E3 B3", sub="A1:3 E1:1", piano="an -:2 A4:2"),
        B("Asus2", extra=2, pad="A2 E3 B3", lh="-:2 A2:2", harp="an -:1 B4:1 E4:2"),
        B("Asus2", extra=3, pad="A2 E3 B3", piano="an -:1 E4:1 A4:2"),
    ]),
    "cl.scope": Section("C", (0.262, 0.285), (0.26, 0.36), [
        B("Fmaj9", pad="A2 E3 G3", sub="F1:4", piano="an -:1 C5:1 A4:2"),
        B("Fmaj9", drop=2, pad="A2 E3 G3", sub="F1:3 C2:1", harp="an -:2 E5:2"),
        B("Dm9", drop=1, pad="A2 E3 C4", sub="D2:4", piano="an C5:2 A4:2"),
        B("G7sus4", pad="D3 G3 C4", sub="G1:4", harp="an -:1 D5:1 G4:2"),
        B("Em7", extra=1, pad="D3 G3 B3", sub="E2:4", piano="an -:2 B4:1 G4:1"),
        B("Am7", extra=2, pad="C3 G3 E4", sub="A1:4", harp="an C5:3 E5:1"),
        B("Dm7", extra=3, pad="D3 F3 C4", sub="D2:4", harp="an A4:1.5 F4:.5 D4:2"),
    ]),
    "cl.ask": Section("C", (0.30, 0.325), (0.36, 0.44), [  # something harmless
        B("Am7", drop=1, pad="C3 G3 E4", sub="A1:4", pizz="E3 0...1.....2.1...", pulse="A4 ......0.....1...", drums="ri1"),
        B("Fmaj7", pad="C3 F3 E4", sub="F1:4", pizz="F3 0..1...2...1....", piano="an -:1 C5:.5 A4:.5 E5:2", drums="sh2"),
        B("G9sus4", pad="D3 F3 C4", sub="G1:4", pizz="G3 0...2...1.3.....", piano="an -:1 D5:2 C5:1", drums="sh5"),
        B("Dm7", extra=1, pad="D3 F3 A3", sub="D2:4", pizz="D3 0.2...1.....3...", piano="an -:2 D5:1 F4:1", drums="ri3"),
        B("Em7", extra=2, pad="D3 G3 B3", sub="E2:4", pizz="E3 0.....2...1...3.", piano="an B4:1.5 G4:.5 E4:2", drums="ri2"),
    ]),
    "cl.proof": Section("C", (0.35, 0.395), (0.48, 0.56), [  # that is the answer
        B("Cadd9", pad="E3 G3 D4", sub="C2:4", viola="C4:2 G4:2", cello="C3:4", piano="th E5:1.5 D5:.5 G5:2", drums="kb2"),
        B("F69", join=True, pad="F3 C4", sub="F1:4", viola="A4:4", cello="F3:2 C3:2", piano="th A5:1 G5:1 D5:2", drums="kb3"),
        B("Am7", extra=1, pad="E3 G3 C4", sub="A1:4", viola="C4:2 E4:2", cello="A2:4", harp="an -:1 C5:1 E5:2", drums="sh1"),
        B("Fmaj7", extra=2, pad="F3 A3 E4", sub="F1:4", viola="C5:4", cello="F3:4", harp="an E5:2 A4:2", drums="sh4"),
        B("Dm7", extra=3, pad="F3 A3 C4", sub="D2:4", viola="D4:2 F4:2", cello="A3:4", harp="an -:1 D5:1 A4:2"),
    ]),
    "cl.temp": Section("C", (0.35, 0.33), (0.42, 0.34), [
        B("Am7", pad="E3 G3 C4", sub="A1:4", vibes="an C5:1.5 A4:.5 G4:2", harp="C4 ....0...1......."),
        B("Bm7", key="Em", pad="D3 F#3 A3", sub="B1:4", vibes="an B4:1 A4:1 D4:2", harp="F#4 0.....1........."),
        B("Cadd9", extra=1, pad="E3 G3 D4", sub="C2:4", vibes="an -:1 E5:1 G4:2", harp="G3 0...1..........."),
        B("Em7", extra=2, pad="D3 G3 B3", sub="E2:4", vibes="an G4:2 B4:2", harp="E4 ......0...1....."),
    ]),
    # --- decide, E minor and G: one thought, a new voice for each permission --------------------------
    # The thought: E4 B4. A4 | G4 A4 F#4
    "dec.gates": Section("Em", (0.32, 0.335), (0.32, 0.38), [  # one, two, three
        B("Em9", pad="E3 B3 F#4", sub="E1:4", pizz="E3 0...1...0...2...", lh="E2:4"),
        B("Cmaj9", pad="E3 B3 D4", sub="C2:4", pizz="E3 0...2...1...0...", harp="an -:2 G4:1 B4:1", drums="kr2"),
        B("Am9", drop=1, pad="E3 G3 B3", sub="A1:4", pizz="E3 1...0...2.1.....", harp="an -:1 E5:1 B4:1 G4:1", drums="ri3"),
        B("G/B", extra=1, pad="D3 G3 D4", sub="B1:4", pizz="D3 0...1...3...1...", harp="an D5:2 B4:2", drums="kr4"),
        B("Em7", extra=2, pad="E3 G3 D4", sub="E1:4", pizz="G3 0...1.2.....0...", harp="an -:3 B4:1", drums="ri2"),
        B("Bm7", pad="D3 F#3 A3", sub="B1:4", pizz="D3 0...2...1...0...", harp="an A4:1 D5:1 F#4:2", drums="kr1"),
    ]),
    "dec.modes": Section("G", (0.325, 0.355), (0.36, 0.4), [  # to be read
        B("Cadd9", pad="E3 G3 D4", sub="C2:4", lh="C3:4", piano="an -:1 E4:1 G4:2", pulse="G3 0.....1.....0..."),
        B("G/B", drop=1, pad="D3 G3 D4", sub="B1:4", piano="an B4:2 D5:2", pulse="D4 ....0.....1.....", drums="ri2"),
        B("Em7", extra=1, pad="D3 G3 B3", sub="E2:4", piano="an -:2 G4:1 E4:1", pulse="B3 0...2.....1....."),
        B("Cmaj7", extra=2, pad="E3 G3 B3", sub="C2:4", piano="an E5:1.5 B4:.5 G4:2", pulse="E4 ....1...0......."),
        B("Am7", extra=3, pad="C3 G3 E4", sub="A1:4", piano="an A4:2 C5:2", pulse="G4 0.....2.....1...", drums="ri1"),
        B("D9sus4", pad="D3 G3 C4", sub="D2:4", piano="an C5:1 A4:1 E4:2", pulse="A3 0...1.....2....."),
    ]),
    "dec.practice": Section("G", (0.37, 0.38), (0.42, 0.44), [
        B("Gadd9", drop=1, pad="D3 G3 A3", sub="G1:4", harp="B3 0.1.2...3.2.4...", pizz="D3 ..0...1.....2..."),
        B("Bm7", pad="D3 F#3 A3", sub="B1:4", harp="D4 1.0.2.3...1.2...", pizz="F#3 0.....2...1.....", drums="kr3"),
        B("Am7", extra=1, pad="C3 G3 E4", sub="A1:4", harp="C4 0.1...3.2...1...", pizz="E3 0...2.....1.....", drums="sh2"),
        B("Cadd9", extra=2, pad="E3 G3 D4", sub="C2:4", harp="E4 0...2.1...3.....", pizz="G3 ..1...0...2.....", drums="kr2"),
    ]),
    "dec.read": Section("Em", (0.35, 0.35), (0.38, 0.36), [  # piano
        B("Em9", pad="E3 G3 D4", sub="E1:4", piano="an E4:1 B4:1.5 A4:.5 G4:1", pulse="B3 0.......1......."),
        B("C69", join=True, pad="E3 G3 C4", sub="C2:4", piano="an G4:1 A4:1 E4:2", pulse="G3 0.....1.....2...", drums="ri3"),
        B("Am9", extra=1, pad="E3 G3 C4", sub="A1:4", piano="an C5:1.5 A4:.5 E4:2", pulse="C4 ....0...1.......", drums="ri1"),
        B("G/B", extra=2, pad="D3 G3 D4", sub="B1:4", piano="an -:1 D5:1 B4:2", pulse="G3 0...1.......2...", drums="ri2"),
    ]),
    "dec.deny": Section("Em", (0.262, 0.252), (0.22, 0.2), [  # the cello alone over a fifth
        B("Em", pad="E3 B3", lh="E2:4", cello="an E3:1 B3:3"),
        B("Em", join=True, pad="E3 B3", cello="an G3:4", sub="E1:4"),
        B("Esus2", drop=1, pad="E3 B3", cello="an F#3:2 B3:2", lh="E2:4"),
        B("Em", extra=1, pad="E3 B3", cello="an E3:4", sub="E1:4", lh="-:1 E2:3"),
        B("Esus4", extra=2, pad="E3 B3", cello="an A3:4", lh="E2:2 E2:2"),
        B("Em", extra=3, pad="E3 B3", cello="an B3:2 E3:2", sub="E1:2 E1:2"),
        B("Em7", drop=2, pad="E3 B3", cello="an D3:2 G3:2", sub="E1:4", lh="-:2 E2:1.5"),
    ]),
    "dec.revise": Section("G", (0.33, 0.37), (0.28, 0.44), [  # vibes
        B("Cmaj9", pad="E3 B3 D4", sub="C2:4", vibes="an E5:1 B5:1.5 A5:.5 G5:1"),
        B("Gadd9/B", join=True, pad="D3 B3 D4", sub="B1:4", vibes="an G5:1 A5:1 D5:2", pizz="G3 ....0.......1..."),
        B("Am9", drop=1, pad="E3 G3 C4", sub="A1:4", vibes="an C5:1.5 E5:.5 B5:2", pizz="E3 0.....1...2....."),
        B("Em7", extra=1, pad="D3 G3 B3", sub="E2:4", vibes="an -:1 G5:1 E5:2", pizz="B3 0...1.......0...", drums="ri2"),
        B("Cadd9", extra=2, pad="E3 G3 D4", sub="C2:4", vibes="an D5:2 G5:2", pizz="E3 ..0...1.....2...", drums="kr4"),
        B("D9sus4", drop=2, pad="D3 G3 C4", sub="D2:4", vibes="an C5:1 A4:1 E5:2", pizz="G3 0...2.1...0.....", drums="kr1"),
    ]),
    "dec.execute": Section("G", (0.35, 0.355), (0.44, 0.46), [  # plucked strings, at work
        B("Em7", pad="D3 G3 B3", sub="E2:4", pizz="an E4:1 B4:.5 G4:.5 A4:1 G4:1", pulse="E4 0..1..0...2.....", drums="kb4"),
        B("Am7", drop=1, pad="C3 G3 E4", sub="A1:4", pizz="an A4:1 E4:.5 G4:.5 C5:2", pulse="G4 ..0..1....0..2..", drums="kr3"),
        B("Bm7", extra=1, pad="D3 F#3 A3", sub="B1:4", pizz="an -:.5 D4:.5 F#4:1 A4:1 D5:1", pulse="F#4 0...1..0....1...", drums="kb2"),
        B("Cadd9", extra=2, pad="E3 G3 C4", sub="C2:4", pizz="an G4:1 E4:1 D4:1 G4:1", pulse="D5 ..0...0...1.....", drums="kr2"),
        B("D7", pad="D3 F#3 C4", sub="D2:4", pizz="an A4:.5 F#4:.5 D4:1 A4:2", pulse="F#4 0..2..1...0.....", drums="kb1"),
    ]),
    "dec.network": Section("G", (0.335, 0.335), (0.46, 0.46), [  # harp
        B("Gadd9", pad="D3 G3 A3", sub="G1:4", harp="an G4:.5 B4:.5 D5:1 A5:1 G5:1", pizz="D3 ........0...1..."),
        B("Cadd9", drop=1, pad="E3 G3 D4", sub="C2:4", harp="an E4:.5 G4:.5 D5:1 E5:2", pizz="C4 0.....0.....1..."),
        B("Em7", extra=1, pad="D3 G3 B3", sub="E2:4", harp="an -:1 B4:1 E5:1 G5:1", pizz="E3 0...1...0.......", drums="ri3"),
        B("G/B", extra=2, pad="D3 G3 D4", sub="B1:4", harp="an D5:1 B4:.5 G4:.5 B4:2", pizz="D3 ....0.1.....2...", drums="kr4"),
        B("Am7", pad="C3 G3 E4", sub="A1:4", harp="an C5:.5 E5:.5 G5:1 E5:1 C5:1", pizz="A3 0...1.....0.....", drums="ri2"),
        B("Em9", extra=3, pad="E3 G3 D4", sub="E1:4", harp="an F#4:1 B4:1 G4:2", pizz="G3 0.....1.0......."),
    ]),
    "dec.control": Section("Em", (0.36, 0.36), (0.38, 0.38), [  # viola
        B("Em9", pad="E3 B3", sub="E1:4", viola="an E4:1 B4:2 G4:1", harp="-:3 F#5:1", lh="E2:4"),
        B("Cmaj7", drop=1, pad="E3 G3", sub="C2:4", viola="an G4:1 A4:1 B4:2", harp="-:2 E5:2", drums="ri3"),
        B("Am7", extra=1, pad="E3 G3", sub="A1:4", viola="an C5:2 A4:2", harp="-:3 E5:1", drums="ri1"),
        B("Bm7", extra=2, pad="D3 A3", sub="B1:4", viola="an F#4:2 D4:2", harp="-:2 D5:1 A5:1"),
        B("D9sus4", pad="D3 A3 C4", sub="D2:4", viola="an G4:2 E4:2", harp="-:1 A4:1 C5:2"),
        B("Em7", extra=3, pad="E3 G3", sub="E1:4", viola="an D4:2 G4:2", harp="-:1 B4:1 D5:2", drums="ri2"),
    ]),
    "dec.once": Section("G", (0.36, 0.35), (0.4, 0.36), [
        B("Cadd9", drop=1, pad="E3 G3 D4", sub="C2:4", lh="C3:2 G3:2", pulse="G4 0...1.....0.....", drums="kr1"),
        B("Gadd9/B", pad="D3 G3 D4", sub="B1:4", piano="th B4:1.5 A4:.5 D5:2", pulse="D4 ........0.1.2..."),
        B("Am11", join=True, pad="C3 G3", sub="A1:4", piano="th E5:1 D5:1 A4:2", pulse="E4 0...1..........."),
        B("Em7", extra=1, pad="D3 G3 B3", sub="E2:4", lh="E2:2 G3:2", pulse="B4 0.....1...0.....", drums="kr3"),
        B("D9sus4", extra=2, pad="D3 G3 C4", sub="D2:4", lh="A3:2 E4:2", pulse="A4 ..0...1.........", drums="ri2"),
        B("Am7", extra=3, pad="E3 G3 C4", sub="A1:4", lh="A2:4", harp="-:2 G4:1 C5:1", drums="kr4"),
    ]),
    # --- build, from E minor to D: the theme gathers and comes home -----------------------------------
    "bld.back": Section("Em", (0.35, 0.36), (0.36, 0.42), [  # the way home
        B("Em7", pad="E3 G3 D4", sub="E1:4", harp="B3 0.1.2...3.4.....", lh="E2:4", piano="an -:2 D5:1 B4:1"),
        B("Gadd9", key="D", drop=1, pad="D3 G3 B3", sub="G1:4", harp="D4 0...1.2...3.....", piano="an A4:2 D4:2"),
        B("Bm7", extra=1, key="D", pad="D3 F#3 A3", sub="B1:4", harp="D4 1...0.2...3.....", piano="an -:1 F#4:1 D5:2", drums="ri3"),
        B("Em9", extra=2, key="D", pad="E3 B3 F#4", sub="E1:4", harp="G4 0.....1.0.......", piano="an B4:2 G4:2"),
    ]),
    "bld.grant": Section("D", (0.37, 0.38), (0.42, 0.46), [
        B("Dadd9", pad="D3 F#3 A3", sub="D2:4", pulse="A3 0.1...2.3...1...", harp="an -:1 E5:1 A4:2", drums="sh1"),
        B("Bm7", drop=1, pad="D3 F#3 A3", sub="B1:4", pulse="B3 0...2.1...3.2...", harp="an D5:1.5 A4:.5 F#4:2", drums="kr1"),
        B("Gmaj7", pad="D3 G3 B3", sub="G1:4", pulse="B3 1.0.2.....3.1...", harp="an -:2 F#5:1 D5:1", drums="sh4"),
        B("F#m7", extra=1, pad="E3 A3 C#4", sub="F#1:4", pulse="A3 0.1...3.2.......", harp="an C#5:1 A4:1 E5:2", drums="sh3"),
        B("Em9", extra=2, pad="E3 G3 D4", sub="E1:4", pulse="B3 0...1.3...2...1.", harp="an B4:1 E5:1 G4:2", drums="kr2"),
        B("A9sus4", pad="E3 G3 D4", sub="A1:4", pulse="E4 0.1...2...3.....", harp="an B4:2 E5:2", drums="sh5"),
        B("Bm9", extra=3, pad="F#3 A3 C#4", sub="B1:4", pulse="B3 0.2.....1...3...", harp="an -:1 D5:1 A4:2", drums="ri2"),
    ]),
    "bld.ask": Section("D", (0.38, 0.39), (0.46, 0.48), [  # the beginning again
        B("Dadd9/F#", pad="D3 A3 E4", sub="F#1:4", piano="th F#4:1.5 E4:.5 A4:2", pulse="D4 ....0...1.2.....", drums="kb2"),
        B("G69", join=True, pad="D3 A3 B3", sub="G1:4", piano="th B4:1 A4:1 E4:2", pulse="A4 ..0.....1.0.....", drums="kb3"),
        B("Bm7", extra=1, pad="D3 F#3 A3", sub="B1:4", harp="F#4 0.2...1.3...2...", pulse="D4 0.....2...1.....", drums="sh4"),
        B("Gmaj9", extra=2, pad="D3 G3 A3", sub="G1:4", harp="B3 0...3.1...2.....", pulse="F#4 ..0...1...0.2...", drums="kb4"),
        B("A7sus4", drop=1, pad="E3 G3 D4", sub="A1:4", harp="A3 0.1.3...2...4...", pulse="E4 ........1...0...", drums="sh2"),
    ]),
    "bld.filter": Section("D", (0.335, 0.345), (0.42, 0.44), [  # reading, pianissimo, but forward
        B("Bm7", pad="F#3 A3", sub="B1:4", pizz="D3 0.....2.....1..."),
        B("Gmaj9", drop=1, pad="D3 B3", sub="G1:4", pizz="D3 0.....3.....1...", pulse="F#4 ........0......."),
        B("Em9", pad="E3 B3", sub="E1:4", pizz="E3 0.....1..3......", drums="ri2"),
        B("A9sus4", extra=1, pad="E3 B3", sub="A1:4", pizz="E3 0.....3.....1...", pulse="G4 ....0..........."),
        B("Dadd9/F#", extra=2, pad="D3 A3", sub="F#1:4", pizz="D3 1........3..2...", pulse="A4 ......0........."),
        B("Em7", extra=3, pad="E3 G3", sub="E1:4", pizz="E3 2.....0.....1...", pulse="B4 ..........0....."),
    ]),
    "bld.board": Section("D", (0.36, 0.38), (0.44, 0.5), [
        B("Dadd9", pad="D3 F#3 E4", sub="D2:4", pizz="F#3 0..2..1..0..3...", pulse="A4 ....0.....1.....", harp="-:3 A4:1"),
        B("Bm7", pad="D3 F#3 A3", sub="B1:4", pizz="D3 0..1..3..2..0...", pulse="F#4 0.......1...0..."),
        B("Gmaj7", drop=2, pad="D3 G3 B3", sub="G1:4", pizz="D3 1..2..0..3..2...", pulse="F#4 ..0...1.......0.", harp="an -:1 D5:1 F#4:2", drums="ri1"),
        B("Em9", pad="E3 G3 F#4", sub="E1:4", pizz="E3 0..3..1..2..0...", pulse="B4 ......0...0.....", viola="D4:4"),
        B("A9sus4", drop=1, pad="E3 G3 D4", sub="A1:4", pizz="G3 0..1..2..0..3...", pulse="E4 0.....2.....1...", viola="B4:4"),
        B("F#m7", extra=1, pad="E3 A3 C#4", sub="F#1:4", pizz="F#3 0..2..3..1..2...", pulse="A4 0...0.....1....."),
        B("Bm7", extra=2, pad="D3 F#3 A3", sub="B1:4", pizz="D3 2..0..1..3..0...", pulse="F#4 ....1...0.......", viola="A4:2 F#4:2"),
        B("Gadd9", extra=3, pad="D3 A3 B3", sub="G1:4", pizz="D3 0..3..2..1..3...", pulse="G4 ..0.......1.0...", viola="D4:4", drums="ri2"),
        B("A7sus4", pad="E3 A3 D4", sub="A1:4", pizz="E3 0..2..1..3..2...", pulse="G4 0...1...0...1...", harp="an A4:1 D5:1 E5:2"),
    ]),
    "bld.tests": Section("D", (0.36, 0.385), (0.5, 0.56), [  # one after another they join
        B("Bm11", pad="D3 A3 E4", sub="B1:4", pizz="th F#4:1.5 E4:.5 A4:2", harp="A4 ....0...1...0...", drums="sh2"),
        B("Em11", join=True, pad="D3 A3 B3", sub="E1:4", pizz="th B4:1 A4:1 E4:2", harp="D5 ..0...1.....0...", cello="G3:4", drums="kr1"),
        B("Bm7", extra=1, pad="D3 F#3 A3", sub="B1:4", pulse="D4 0.1...2.3.1.....", cello="F#3:2 D3:2", drums="kr3"),
        B("Em9", extra=2, pad="E3 G3 F#4", sub="E1:4", pulse="B3 0...2.1.3...2...", cello="B3:4", drums="kr2"),
        B("A9sus4", drop=1, pad="E3 G3 D4", sub="A1:4", pulse="E4 0.1.2...1.3.....", cello="E3:2 G3:2", viola="B4:2 A4:2", drums="kb1"),
    ]),
    "bld.run": Section("D", (0.335, 0.35), (0.56, 0.64), [  # the answer, up to its last step
        B("Gmaj9", drop=1, pad="D3 G3 A3", sub="G1:4", pulse="B3 0.1.3.2.4...3...", viola="F#4:2 A4:2", cello="G3:4", drums="all3"),
        B("Em7", extra=1, pad="E3 G3 B3", sub="E1:4", pulse="B3 0.2.1...3.4.2...", viola="G4:2 B4:2", cello="E3:4", drums="all4"),
        B("Bm7", extra=2, pad="D3 F#3 A3", sub="B1:4", pulse="D4 0...1.3.2.1.4...", viola="F#4:4", cello="D3:2 F#3:2", drums="all2"),
        B("Bm7", pad="D3 F#3 A3", sub="B1:4", piano="th B4:1.5 A4:.5 F#4:1 A4:1", pulse="D4 0...2...1...3...", cello="D3:2 F#3:2", drums="all1"),
        B("A9sus4", join=True, pad="E3 G3 D4", sub="A1:4", piano="th F#4:1 E4:1 A4:2", pulse="E4 ....0.1.2.3.4...", viola="B4:4", cello="A2:4", drums="all5"),
    ]),
    "build.link": Section("D", (0.40, 0.40), (0.6, 0.6), [
        B("A9sus4", pad="E3 G3 D4", sub="A1:3", viola="B4:3", cello="G3:3", harp="E4:1 G4:1 A4:1"),
    ]),
    "bld.summit": Section("D", (0.38, 0.37), (0.66, 0.6), [  # passed: open, but not home
        B("Gadd9", pad="G2 D3 B3 D4", sub="G1:4", lead="an B4:2 D5:2", viola="A4:4", cello="D3:2 B3:2", harp="G4 0.1.2.3...2.1...", drums="all2"),
        B("Em9", extra=1, pad="E3 G3 F#4", sub="E1:4", lead="an B4:4", viola="D4:4", cello="G3:4", harp="B4 0...1.2...0.....", drums="kb3"),
        B("Bm7", extra=2, pad="D3 F#3 A3", sub="B1:4", lead="an A4:2 F#4:2", viola="D4:4", cello="F#3:4", harp="F#4 0.2...3...1.....", drums="kb2"),
    ]),
    "bld.use": Section("D", (0.36, 0.29), (0.5, 0.38), [  # hands on it
        B("Bm7", pad="D3 F#3 A3", sub="B1:4", harp="F#4 0.1...3.2...1...", pizz="D3 0.......2...1...", drums="sh3"),
        B("Em9", drop=1, pad="E3 G3 F#4", sub="E1:4", harp="D4 0...3.1...2.....", pizz="G3 ....0.1.....2...", drums="sh4"),
        B("Dadd9/F#", extra=1, pad="D3 A3 E4", sub="F#1:4", harp="A4 1...0.....2.....", pizz="F#3 0...1.....0.....", drums="sh1"),
        B("Em7", extra=2, pad="E3 G3 B3", sub="E1:4", harp="D5 0.....1...0.....", pizz="E3 0.....2...1.....", drums="sh5"),
        B("Gmaj9", pad="D3 G3", sub="G1:4", piano="th B4:1.5 A4:.5 F#4:1 A4:1"),
    ]),
    "bld.refresh": Section("D", (0.265, 0.285), (0.36, 0.26), [  # one step short of home, a held breath
        B("Bm11", pad="D3 A3", sub="B1:4", piano="th F#4:1.5 E4:.5 A4:2~6"),
        B("Asus4", drop=1, pad="D3 A3", viola="A4:4", cello="A3:4", lh="A1:4"),
        B("Asus4", extra=1, pad="D3 A3", cello="A3:4", lh="-:2 E3:2"),
        B("A5", extra=2, pad="E3 A3", viola="E4:4", lh="A1:4"),
    ]),
    "bld.summit.link": Section("D", (0.36, 0.36), (0.26, 0.26), [
        B("Asus4", pad="D3 A3", viola="A4:3", lh="A1:3"),
    ]),
    "bld.peak": Section("D", (0.345, 0.395), (0.66, 0.75), [  # still selected: the last step
        B("Dadd9", pad="D3 A3 E4 F#4", sub="D2:4", piano="th D5:4", lead="th D5:4", viola="-:1 F#4:1 A4:2", cello="-:1 D3:1 A3:2", harp="F#4 ....0.1.2.3.4.3."),
        B("Em9", extra=1, pad="E3 G3 D4", sub="E1:4", lead="an B4:2 G5:2", viola="G4:2 B4:2", cello="E3:4", harp="F#4 0.1...3.2.4.....", drums="all3"),
        B("Dadd9/F#", extra=2, pad="D3 A3 D4", sub="F#1:4", lead="an A4:2 F#5:2", viola="F#4:4", cello="A3:4", harp="D4 0.2.3...1.4.....", drums="all4"),
    ]),
    "bld.result": Section("D", (0.395, 0.385), (0.75, 0.56), [
        B("Bm11", pad="D3 F#3 D4", sub="B1:4", piano="th F#5:1.5 E5:.5 A5:2", lead="th F#5:1.5 E5:.5 A5:2", viola="F#4:4", cello="F#3:2 D3:2", harp="A4 ....0.1.3...2...", drums="all1"),
        B("G69", join=True, pad="G2 D3 B3 D4", sub="G1:4", piano="th B5:1 A5:1 E5:2", lead="th B5:1 A5:1 E5:2", viola="B4:4", cello="G3:2 D3:2", harp="G4 ....0.2.1...3...", drums="all2"),
        B("Bm7", extra=1, pad="D3 F#3 D4", sub="B1:4", piano="an D5:1 A4:1 F#5:2", viola="F#4:4", cello="B3:2 A3:2", harp="D4 0.1...2.3...1...", drums="kb3"),
        B("Em9", extra=2, pad="E3 G3 D4", sub="E1:4", piano="an G5:1.5 F#5:.5 B4:2", viola="G4:4", cello="E3:4", harp="B3 0...2.4...3.....", drums="kb1"),
    ]),
    "bld.explore": Section("D", (0.36, 0.34), (0.54, 0.44), [  # let go, and turn towards F
        B("Dadd9/F#", drop=1, pad="F#2 D3 A3", sub="F#1:4", piano="th F#5:1 E5:1 D5:2", viola="A4:2 F#4:2", cello="A3:4", harp="D4 0...1...2......."),
        B("Am7", key="G", pad="E3 G3 C4", sub="A1:4", viola="E4:4", harp="C4 0.1...2.....3...", piano="an -:2 C5:1 G4:1"),
        B("Em7", extra=1, pad="E3 G3 D4", sub="E1:4", viola="D4:4", harp="B3 0...2...1.......", piano="an B4:2 G4:2"),
        B("Gadd9", extra=2, pad="D3 G3 A3", sub="G1:4", viola="B3:4", harp="D4 0.1.....2...1...", piano="an -:1 A4:1 D5:2"),
        B("Cadd9", extra=3, key="G", pad="E3 G3 D4", sub="C2:4", viola="G4:4", harp="E4 0.....1...2.....", piano="an E5:2 D5:2"),
    ]),
    "bld.explore.link": Section("F", (0.34, 0.34), (0.44, 0.44), [
        B("C9sus4", pad="C3 G3 D4", sub="C2:3", viola="G4:3", harp="G4:1 D5:1 C5:1"),
    ]),
    "bld.peak.link": Section("D", (0.38, 0.38), (0.5, 0.5), [
        B("Em7", pad="E3 G3 D4", sub="E1:3", viola="G4:3", harp="B4:1 E5:1 D5:1"),
    ]),
    # --- chatgpt, F: vibes over a wide pad ------------------------------------------------------------
    "gpt.plan": Section("F", (0.34, 0.335), (0.38, 0.4), [  # first a sober look
        B("Dm7", drop=1, pad="C3 F3 A3", sub="D2:4", lh="D2:4", vibes="an A4:1.5 C5:.5 F4:2"),
        B("C7sus4", pad="C3 F3 A#3", sub="C2:4", vibes="an -:1 G4:1 C5:2", pulse="F4 0.......1......."),
        B("Gm7", extra=1, pad="D3 F3 A#3", sub="G1:4", vibes="an -:1 D5:1 A#4:2", lh="G2:4"),
        B("Bbmaj7", extra=2, pad="D3 F3 A3", sub="Bb1:4", vibes="an F5:2 D5:2", lh="Bb1:4"),
        B("Am7", extra=3, pad="C3 G3 E4", sub="A1:4", vibes="an -:2 C5:1 E5:1", lh="A1:4"),
    ]),
    "gpt.platform": Section("F", (0.33, 0.345), (0.42, 0.48), [
        B("Fadd9", pad="C3 A3 G4", sub="F1:4", vibes="an A4:1 C5:1 G5:2", pulse="F4 0...1.....0.2..."),
        B("Dm7", drop=1, pad="C3 A3 F4", sub="D2:4", vibes="an -:1 F5:1 D5:2", pulse="A4 ....0...1.....0."),
        B("Bbmaj7", pad="D3 F3 A3", sub="Bb1:4", vibes="an C5:1 D5:1 A4:2", pulse="F4 0.1.....2...0...", drums="sh5"),
        B("Am7", extra=1, pad="C3 G3 E4", sub="A1:4", vibes="an E5:2 G4:2", pulse="C5 ..0...1.....0...", drums="sh4"),
        B("Gm9", extra=2, pad="D3 F3 A3", sub="G1:4", vibes="an Bb4:1.5 D5:.5 F5:2", pulse="D4 0.....2...1.....", drums="kr3"),
    ]),
    "gpt.codemcp": Section("F", (0.37, 0.36), (0.48, 0.44), [
        B("Gm9", pad="D3 F3 A3", sub="G1:4", vibes="an D5:2 A4:2", harp="A#3 ....0.2...1.3...", drums="kr2"),
        B("C9sus4", drop=1, pad="C3 G3 D4", sub="C2:4", vibes="an -:2 F5:1 D5:1", harp="C4 0.1...2...3.....", drums="sh1"),
        B("Bbmaj7", extra=1, pad="D3 F3 D4", sub="Bb1:4", vibes="an F5:1 D5:1 A4:2", harp="F4 0...1.....2.....", drums="sh3"),
        B("Dm9", extra=2, pad="C3 F3 E4", sub="D2:4", vibes="an A4:1.5 D5:.5 E5:2", harp="C4 0.2...1.......3.", drums="kr4"),
        B("Fadd9/A", pad="C3 F3 A3", sub="A1:4", vibes="an C5:1 A4:1 G4:2", harp="F4 1...0...2.......", drums="sh4"),
        B("Gm7", extra=3, pad="D3 F3 A#3", sub="G1:4", vibes="an -:1 Bb4:1 F4:2", harp="F4 0.....2.1......."),
    ]),
    "gpt.add": Section("F", (0.37, 0.37), (0.44, 0.46), [
        B("Bbmaj7", pad="D3 F3 A3", sub="Bb1:4", pulse="D4 0.1...2.1...3...", vibes="an -:1 D5:1 F5:2", drums="kr1"),
        B("Fadd9/A", drop=2, pad="C3 F3 A3", sub="A1:4", pulse="C4 0...2.1...3.2...", vibes="an G5:1 C5:1 A4:2"),
        B("Gm7", drop=1, pad="D3 F3 A#3", sub="G1:4", pulse="D4 1.0.2...1...0...", vibes="an -:2 A#4:1 D5:1", drums="kr3"),
        B("Dm7", extra=1, pad="D3 A3 C4", sub="D2:4", pulse="F4 0.....1.0...2...", vibes="an F5:2 C5:2", drums="sh5"),
        B("Bb69", extra=2, pad="D3 G3 C4", sub="Bb1:4", pulse="F4 ..1...0...1.....", vibes="an D5:1.5 C5:.5 G4:2", drums="kr2"),
        B("C9sus4", pad="C3 G3 D4", sub="C2:4", pulse="F4 0.1...2...1.....", vibes="an C5:3", drums="sh3"),
        B("Am7", extra=3, pad="C3 G3 E4", sub="A1:4", pulse="E4 0...1.0.....2...", vibes="an E5:1 C5:1 G4:2"),
    ]),
    "gpt.ask": Section("F", (0.38, 0.38), (0.5, 0.52), [  # the same question, the same answer
        B("Fadd9", pad="C3 F3 A3", sub="F1:4", vibes="th A5:1.5 G5:.5 C6:2", pulse="C4 0.1...3.2...1...", viola="C4:4", drums="kb2"),
        B("Bb69", join=True, pad="D3 F3 C4", sub="Bb1:4", vibes="th D6:1 C6:1 G5:2", pulse="F4 0...1.0...2.....", viola="D4:4", drums="kb3"),
        B("Gm7", extra=1, pad="D3 F3 A#3", sub="G1:4", vibes="an A#4:1 D5:1 F5:2", pulse="D4 0.2...1.....3...", drums="sh4"),
        B("Dm7", extra=2, pad="D3 F3 A3", sub="D2:4", vibes="an -:1 A5:1 F5:2", pulse="A3 0.1...3...2.....", drums="sh1"),
        B("Am7", key="C", drop=1, pad="C3 E3 A3", sub="A1:4", vibes="an E5:1 C5:1 G4:2", pulse="E4 0.....1...0.....", drums="sh2"),
    ]),
    # --- cloudflare, C: harp and pulse ----------------------------------------------------------------
    "cf.named": Section("C", (0.36, 0.38), (0.42, 0.5), [  # an address that stays
        B("Fmaj9", pad="C3 G3 E4", sub="F1:4", harp="A3 0.1.2.3...4.2...", lh="F2:4"),
        B("Cadd9/E", pad="E3 G3 D4", sub="E2:4", harp="G3 0.2.1...3.4.2...", piano="an -:2 G4:1 C5:1", drums="kb3"),
        B("Dm7", drop=1, pad="D3 F3 A3", sub="D2:4", harp="A3 0...1.2.4...3...", piano="an A4:2 F4:2"),
        B("Am7", drop=2, pad="C3 G3 E4", sub="A1:4", harp="E4 0.1...2.3.....1.", piano="an -:1 C5:1 E5:2", drums="kb4"),
        B("Bbmaj9", extra=1, key="F", pad="D3 F3 C4", sub="Bb1:4", harp="D4 0.3...1...2.....", piano="an D5:1 C5:1 A4:2", drums="sh5"),
        B("Fadd9/A", extra=2, pad="C3 F3 A3", sub="A1:4", harp="C4 0...2.3...1.....", piano="an C5:1.5 A4:.5 G4:2", drums="kb2"),
        B("Em7", extra=3, pad="D3 G3 B3", sub="E2:4", harp="E4 0.2.....1...3...", piano="an -:2 B4:1 G4:1", drums="sh3"),
        B("G7sus4", pad="D3 G3 C4", sub="G1:4", harp="C4 0.1.3.2...1.....", piano="an D5:1.5 C5:.5 G4:2", drums="kb1"),
    ]),
    "cf.dash": Section("C", (0.335, 0.345), (0.46, 0.46), [
        B("Am7", pad="C3 G3 E4", sub="A1:4", pulse="A3 0.1...2.3...1...", harp="an -:2 C5:1 E5:1"),
        B("Fmaj7", drop=1, pad="C3 F3 E4", sub="F1:4", pulse="A3 0...1.3...2.1...", harp="an A4:1 C5:1 E5:2", drums="kb2"),
        B("Dm9", extra=1, pad="D3 F3 E4", sub="D2:4", pulse="C4 0.2...1...3.....", harp="an D5:2 A4:2", drums="sh5"),
        B("C/G", extra=2, pad="C3 E3 G3", sub="G1:4", pulse="G3 0...2.1.....3...", harp="an -:1 G4:1 C5:2", drums="kb3"),
        B("G9sus4", pad="D3 F3 C4", sub="G1:4", pulse="G3 0.1...3...2.....", harp="an D5:1 A4:1 G4:2", drums="sh1"),
    ]),
    "cf.check": Section("C", (0.38, 0.385), (0.5, 0.54), [  # asked, answered
        B("Cadd9", pad="E3 G3 D4", sub="C2:4", harp="th E5:1.5 D5:.5 G5:2", pulse="G4 0...1...0...2...", cello="C3:2 G3:2", drums="kb2"),
        B("Am11", join=True, pad="E3 G3 D4", sub="A1:4", harp="th A5:1 G5:1 D5:2", pulse="C5 ..0...1.......0.", cello="A2:4", drums="kb4"),
        B("Fmaj7", extra=1, pad="F3 A3 E4", sub="F1:4", harp="an C5:1 A4:1 E5:2", pulse="A4 0...1.....0.....", cello="F3:4", drums="sh4"),
        B("Dm7", extra=2, pad="D3 F3 C4", sub="D2:4", harp="an A4:1.5 D5:.5 F5:2", pulse="F4 0.....1...2.....", cello="A3:4", drums="sh3"),
        B("Em7", drop=1, pad="D3 G3 B3", sub="E2:4", harp="an -:1 B4:1 G4:2", pulse="E4 0.......1......."),
    ]),
    "cf.quick": Section("C", (0.345, 0.34), (0.46, 0.5), [
        B("Fmaj7", pad="C3 A3 E4", sub="F1:4", harp="F4 0.1.3...2...1...", pulse="C5 ....0.....0.1...", lh="F2:4"),
        B("Cadd9/E", pad="E3 G3 D4", sub="E2:4", harp="G4 0...2.1.3.......", pulse="C5 ..0.....1...0...", drums="sh4"),
        B("Dm7", drop=1, pad="D3 A3 C4", sub="D2:4", harp="F4 0.2...1...3.2...", pulse="A4 0...0.1.....0...", drums="sh5"),
        B("Am7", extra=1, pad="C3 G3 E4", sub="A1:4", harp="C4 0.1.2.....4.3...", pulse="E5 ....0...0.......", drums="kb2"),
        B("F69", extra=2, pad="C3 A3 D4", sub="F1:4", harp="G4 1...0.2...3.....", pulse="A4 0.....1...0.....", drums="sh3"),
        B("G9sus4", pad="D3 F3 C4", sub="G1:4", harp="A3 0.1...3.2...4...", pulse="D5 ..0...0...1....."),
    ]),
    "cf.oauth": Section("C", (0.33, 0.33), (0.38, 0.36), [  # careful, another address
        B("Am9", pad="E3 G3 B3", sub="A1:4", harp="an E5:2 B4:2"),
        B("Dm9", drop=1, pad="D3 A3 E4", sub="D2:4", harp="an D4:2 A4:2"),
        B("C9sus4", key="F", pad="C3 G3 D4", sub="C2:4", harp="an F4:1 A#4:1 D5:2"),
        B("Em7", extra=1, pad="D3 G3 B3", sub="E2:4", harp="an -:2 G4:1 D5:1"),
        B("Fmaj7", extra=2, pad="C3 A3 E4", sub="F1:4", harp="an C5:3 A4:1"),
    ]),
    # --- other, F: three things, plucked and answered --------------------------------------------------
    "oth.add": Section("F", (0.345, 0.355), (0.42, 0.46), [
        B("Fadd9", pad="C3 A3 G4", sub="F1:4", pizz="A3 0..1..2.....1...", vibes="an -:2.5 G5:.5 C5:1", drums="sh2"),
        B("Dm7", pad="C3 A3 F4", sub="D2:4", pizz="D3 0..1..2.....3...", vibes="an -:2.5 F5:.5 A4:1", drums="sh4"),
        B("Bbmaj7", drop=1, pad="D3 A3 F4", sub="Bb1:4", pizz="F3 0..1..2..1......", vibes="an -:2 D5:.5 A4:.5 F4:1"),
        B("Am7", extra=1, pad="C3 G3 E4", sub="A1:4", pizz="E3 0..1..3.....2...", vibes="an -:2.5 E5:.5 G4:1", drums="sh1"),
        B("Bb69", extra=2, pad="D3 G3 C4", sub="Bb1:4", pizz="G3 2..1..0.....1...", vibes="an -:1 G5:1 D5:2", drums="sh5"),
        B("Dm9", extra=3, pad="D3 A3 E4", sub="D2:4", pizz="F3 0..1..2.....3...", vibes="an C5:2 A4:2"),
        B("Gm7", pad="D3 A#3 F4", sub="G1:4", pizz="D3 2..0..1.....2...", vibes="an D5:1.5 A#4:.5 F4:2", drums="sh3"),
    ]),
    "oth.ask": Section("F", (0.36, 0.37), (0.46, 0.5), [  # the same question, answered once more
        B("C9sus4", drop=1, pad="C3 G3 D4", sub="C2:4", pizz="D3 0..1..2..0..1...", vibes="an -:1 A#4:1 D5:2", drums="sh5"),
        B("Fadd9", pad="C3 F3 A3", sub="F1:4", vibes="th A5:1.5 G5:.5 C6:2", pizz="F3 0.....2...1.2...", viola="C4:4", cello="F3:4", drums="kb2"),
        B("Bbmaj9", extra=1, pad="D3 F3 C4", sub="Bb1:4", pizz="D3 0..2..1.....3...", vibes="an D5:2 A4:2", drums="sh1"),
        B("Gm9", extra=2, pad="D3 F3 A3", sub="G1:4", pizz="D3 1..0..2.....1...", vibes="an -:2 A#4:1 D5:1", drums="sh4"),
        B("Am7", extra=3, pad="C3 G3 E4", sub="A1:4", pizz="G3 0..2..1......0..", vibes="an C5:1.5 E5:.5 G4:2"),
    ]),
    # --- bearer, A minor: pizzicato and piano ----------------------------------------------------------
    "br.local": Section("Am", (0.32, 0.345), (0.36, 0.4), [  # a client on this computer
        B("Am9", pad="E3 G3 B3", sub="A1:4", lh="A2:4", pizz="C4 0...1.....2.....", piano="an -:1 B4:1 G4:2"),
        B("Dm7", drop=1, pad="D3 F3 C4", sub="D2:4", pizz="F3 0..2...1..0.....", piano="an -:2 F4:1 A4:1", drums="ri2"),
        B("Fmaj7", extra=1, pad="C3 F3 E4", sub="F1:4", pizz="A3 0...2...1.......", piano="an -:2 A4:1 C5:1", drums="ri3"),
        B("Cadd9", extra=2, pad="E3 G3 D4", sub="C2:4", pizz="C4 0.....2...1.....", piano="an G4:2 E4:2"),
        B("G9sus4", extra=3, pad="D3 F3 C4", sub="G1:4", pizz="G3 0..1.....2..1...", piano="an D5:1 C5:1 A4:2"),
    ]),
    "br.create": Section("Am", (0.36, 0.37), (0.4, 0.44), [
        B("Am7", pad="C3 G3 E4", sub="A1:4", pizz="A3 0..1..2...1.....", piano="an -:2 A4:1 C5:1", drums="ri1"),
        B("Fmaj7", pad="C3 F3 E4", sub="F1:4", pizz="F3 0..2..1.....3...", piano="an C5:1 A4:1 E4:2", drums="kr1"),
        B("Dm7", drop=1, pad="D3 F3 C4", sub="D2:4", pizz="D3 0..1..3...2.....", piano="an -:1 D5:1 A4:2", drums="ri3"),
        B("Cadd9", extra=1, pad="E3 G3 D4", sub="C2:4", pizz="G3 0..2...1..0.....", piano="an E5:2 G4:2", drums="kr3"),
        B("Bm7", extra=2, key="Em", pad="D3 F#3 A3", sub="B1:4", pizz="F#3 0..1...2..1.....", piano="an D5:1.5 B4:.5 F#4:2", drums="ri2"),
        B("Em7", pad="D3 G3 B3", sub="E2:4", pizz="E3 0..2..1...0.....", piano="an B4:1 G4:1 E4:2", drums="kr2"),
    ]),
    "br.once": Section("Am", (0.32, 0.32), (0.34, 0.32), [  # only this one time
        B("Am9", pad="E3 G3 B3", sub="A1:4", piano="an -:1 E5:3", lh="A1:4"),
        B("Fmaj7", drop=1, pad="C3 A3 E4", sub="F1:4", piano="an C5:4", lh="F1:2 A3:2"),
        B("Dm9", extra=1, pad="D3 A3 E4", sub="D2:4", lh="D2:4", piano="an -:2 D4:2"),
        B("Cadd9", extra=2, pad="E3 G3 D4", sub="C2:4", piano="an -:1 G4:3"),
        B("Em7", pad="D3 G3 B3", sub="E2:4", piano="an G4:2 B4:2"),
    ]),
    "br.check": Section("Em", (0.37, 0.37), (0.44, 0.46), [
        B("Gadd9", key="G", pad="D3 G3 A3", sub="G1:4", pizz="th B4:1.5 A4:.5 D5:2", lh="G2:4", harp="E4 ....0...1...2...", drums="kb4"),
        B("Am7", extra=1, key="G", pad="C3 G3 E4", sub="A1:4", pizz="an C5:1 A4:1 G4:2", harp="A4 ..0.....1...0...", drums="kr1"),
        B("G/B", extra=2, key="G", pad="D3 G3 D4", sub="B1:4", pizz="an -:1 D5:1 B4:2", harp="G4 0.....1...2.....", drums="kr3"),
        B("D9sus4", key="G", pad="D3 G3 C4", sub="D2:4", pizz="an A4:1 G4:1 E4:2", harp="C5 0...1...0.......", drums="ri1"),
    ]),
    # --- recover, B minor and G to A --------------------------------------------------------------------
    "rec.fail": Section("D", (0.34, 0.35), (0.34, 0.38), [  # a small question
        B("Bm7", pad="D3 F#3 A3", sub="B1:4", lh="B1:4", piano="an F#4:1.5 E4:.5 D4:2", drums="ri2"),
        B("Gmaj7", drop=1, pad="D3 G3 B3", sub="G1:4", lh="G2:4", piano="an -:1 F#4:1 A4:1 B4:1", pulse="D4 0.......1......."),
        B("Em7", extra=1, pad="D3 G3 B3", sub="E2:4", piano="an G4:2 E4:2", pulse="B3 ....0.....1.....", drums="ri3"),
        B("Bm9", extra=2, pad="F#3 A3 C#4", sub="B1:4", piano="an -:2 C#5:1 A4:1", pulse="F#4 0.....0........."),
        B("F#m7", pad="E3 A3 C#4", sub="F#1:4", piano="an A4:1 E4:1 C#4:1.5", pulse="A4 ....0.......0...", drums="ri1"),
    ]),
    "rec.revoke": Section("D", (0.35, 0.35), (0.38, 0.4), [
        B("Gadd9", drop=1, pad="D3 G3 A3", sub="G1:4", viola="B4:2 D4:2", harp="B3 0.1...2...3....."),
        B("Dadd9/F#", pad="D3 A3 E4", sub="F#1:4", viola="A4:4", harp="A3 0...1.2.....3...", piano="an -:2 D5:1 A4:1"),
        B("Bm7", extra=1, pad="D3 F#3 A3", sub="B1:4", viola="D4:4", harp="F#4 0...2...1......."),
        B("Em7", extra=2, pad="E3 G3 D4", sub="E1:4", viola="G4:4", harp="E4 0.....3...1.....", piano="an B4:2 G4:2"),
        B("Gmaj7", extra=3, pad="D3 G3 B3", sub="G1:4", viola="B4:2 D4:2", harp="D4 0.....2.1......."),
    ]),
    "rec.stop": Section("D", (0.35, 0.35), (0.4, 0.42), [
        B("Em7", drop=1, pad="E3 G3 D4", sub="E1:4", viola="B4:4", harp="E4 0.1...3...2....."),
        B("A7sus4", pad="E3 G3 D4", sub="A1:4", viola="A4:4", harp="A3 0...1...3.2...1.", lh="A1:4"),
        B("Gmaj7", extra=1, pad="D3 G3 B3", sub="G1:4", viola="F#4:4", harp="D4 0.2.....1......."),
        B("Bm7", extra=2, pad="D3 F#3 A3", sub="B1:4", viola="F#4:2 D4:2", harp="B3 1...0...2...3..."),
        B("Em9", extra=3, pad="E3 G3 F#4", sub="E1:4", viola="D4:4", harp="G4 0...2.....1....."),
    ]),
    # --- close, D: the answer once more, and home with the signature ----------------------------------
    "end.board": Section("D", (0.35, 0.35), (0.44, 0.44), [
        B("Bm7", pad="D3 F#3 A3", sub="B1:4", piano="th B4:1.5 A4:.5 F#4:1 A4:1", viola="F#4:4", cello="F#3:4"),
        B("Gmaj7", extra=1, pad="D3 G3 B3", sub="G1:4", lh="G2:4", harp="an -:1 F#4:1 B3:2", viola="D4:4", cello="G3:4"),
        B("Em9", extra=2, pad="E3 G3 F#4", sub="E1:4", lh="E2:4", harp="an G4:2 D4:2", viola="B3:4"),
    ]),
    "end.line": Section("D", (0.36, 0.36), (0.44, 0.42), [  # one step short
        B("A9sus4", pad="E3 G3 D4", sub="A1:4", piano="th F#4:1 E4:1 A3:2", viola="B3:4", cello="G3:4"),
        B("G69", extra=1, pad="D3 A3 B3", sub="G1:4", lh="G2:4", viola="D4:4", cello="G3:4", harp="B3 0...1...2......."),
        B("Em7", extra=2, pad="E3 G3 B3", sub="E1:4", lh="E2:4", viola="D4:4", harp="D4 0.....1........."),
    ]),
    "close.link": Section("D", (0.36, 0.36), (0.42, 0.42), [
        B("A9sus4", pad="E3 G3 D4", sub="A1:3", piano="th F#4:1 E4:1 A3:1", viola="B3:3", cello="G3:3"),
    ]),
    "end.line.link": Section("D", (0.36, 0.36), (0.42, 0.42), [
        B("A9sus4", pad="E3 G3 D4", sub="A1:3", viola="E4:3", cello="A3:3"),
    ]),
    "end.home": Section("D", (0.36, 0.355), (0.44, 0.38), [  # the signature sounds above, then the strings recall it
        B("Dadd9", pad="D3 A3 E4 F#4", sub="D2:4", piano="th D4:4", lh="D2:4~12", viola="F#4:4", cello="D3:2 F#3:1.5 E3:.5"),
        B("Dadd9", join=True, pad="D3 A3 E4 F#4", sub="D2:4~12", viola="D4:4~12", cello="A3:4~12", piano="an -:1 F#5:1 E5:1 A4:1~8", lh="D3:4~12"),
        B("Dadd9", extra=1, pad="D3 A3 E4 F#4", lh="-:1 D2:3~8"),
        B("Dadd9", extra=2, pad="D3 A3 E4 F#4", harp="-:2 A3:2~6"),
    ]),
    "end.home.link": Section("D", (0.35, 0.35), (0.38, 0.38), [
        B("Dadd9", pad="D3 A3 E4 F#4", sub="D2:3~8", viola="D4:3~8", cello="A3:3~8"),
    ]),
}
