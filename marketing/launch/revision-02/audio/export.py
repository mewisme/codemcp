"""The score for people: a Standard MIDI File and a readable table."""

import struct
from itertools import groupby

from clock import AUDIO, BARS, BEAT, CUES, at, bar_of
from score import CHORDS, Note, name_of

TICKS = 480  # per beat
# part: (General MIDI programme, channel)
VOICES = {
    "piano": (0, 0), "violin": (48, 1), "solo": (40, 2), "viola": (48, 3), "cello": (48, 4), "arco": (43, 5),
    "pizz_violin": (45, 6), "pizz_viola": (45, 7), "pizz_cello": (45, 8), "bass": (32, 10), "harp": (46, 11),
    "glock": (9, 12), "marimba": (12, 13), "wood": (115, 14), "bell": (14, 15),
}


def bells() -> list[Note]:
    return [Note("bell", 83, CUES[c], 180, v, True) for c, v in (("ding1", 0.8), ("ding2", 0.88), ("dingOnce", 1.0), ("dingFinal", 0.62))]


def _varlen(n: int) -> bytes:
    out = [n & 0x7F]
    while n := n >> 7:
        out.append(n & 0x7F | 0x80)
    return bytes(reversed(out))


def _track(events: list[tuple[int, int, bytes]]) -> bytes:
    data, now = b"", 0
    for tick, _, message in sorted(events):
        data += _varlen(tick - now) + message
        now = tick
    data += b"\x00\xff\x2f\x00"
    return b"MTrk" + struct.pack(">I", len(data)) + data


def write_midi(notes: list[Note]) -> None:
    head = [(0, 0, b"\xff\x51\x03" + (600_000).to_bytes(3, "big")), (0, 0, b"\xff\x58\x04\x03\x02\x18\x08"), (0, 0, b"\xff\x59\x02\x01\x00")]
    for cue, frame in CUES.items():
        text = cue.encode()
        head.append((round(frame / BEAT * TICKS), 1, b"\xff\x06" + _varlen(len(text)) + text))
    tracks = [_track(head)]
    everything = notes + bells()
    for part, (programme, channel) in VOICES.items():
        text = part.encode()
        events = [(0, 0, b"\xff\x03" + _varlen(len(text)) + text), (0, 1, bytes([0xC0 | channel, programme]))]
        for n in (n for n in everything if n.part == part):
            on, off = round(n.frame / BEAT * TICKS), round((n.frame + n.frames) / BEAT * TICKS)
            events.append((on, 3, bytes([0x90 | channel, n.midi, max(1, min(127, round(n.v * 127)))])))
            events.append((off, 2, bytes([0x80 | channel, n.midi, 0])))
        tracks.append(_track(events))
    (AUDIO / "score.mid").write_bytes(b"MThd" + struct.pack(">IHHH", 6, 1, len(tracks), TICKS) + b"".join(tracks))


def write_table(notes: list[Note]) -> None:
    lines = ["Once. Waltz, 3/4, 100 BPM, 42 bars. Times are bar.beat; velocities are in per cent.", ""]
    everything = sorted(notes + bells(), key=lambda n: (n.frame, n.part, n.midi))
    for bar in range(1, BARS + 1):
        first = at(bar)
        chords = "  ".join(f"{symbol} @{beat:g}" for b, beat, symbol, _ in CHORDS if b == bar)
        cues = "  ".join(f"{c}={f}" for c, f in CUES.items() if bar_of(f) == bar)
        lines.append(f"Bar {bar:2d}  frame {first:4.0f}   {chords or '(as before)'}   {cues}".rstrip())
        here = [n for n in everything if bar_of(max(0, n.frame)) == bar]
        for part, group in groupby(sorted(here, key=lambda n: (n.part, n.frame, n.midi)), key=lambda n: n.part):
            cells = [f"{1 + (n.frame - first) / BEAT:.2f} {name_of(n.midi)} {n.v * 100:.0f}" for n in group]
            lines.append(f"    {part:12s} " + " | ".join(cells))
        lines.append("")
    (AUDIO / "score.txt").write_text("\n".join(lines), encoding="utf-8", newline="\n")
