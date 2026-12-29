"""The score for people: a readable table and a Standard MIDI File."""

import struct
from itertools import groupby

from common import AUDIO, FPS, Note, Score, name_of
from harmony import DRUMS, BarSlot

TICKS = 480  # per beat
# part: (General MIDI programme, channel). Percussion shares channel 10.
VOICES = {
    "piano": (0, 0), "pad": (89, 1), "pulse": (88, 2), "lead": (81, 3), "sub": (38, 4), "vibes": (11, 5), "cello": (42, 6),
    "harp": (46, 7), "pizz": (45, 8), "viola": (41, 10),
}
DRUM_KEYS = {"kick": 36, "brush": 40, "shaker": 82, "rim": 37}
DRUM_CHANNEL = 9
ORDER = ("piano", "vibes", "lead", "viola", "cello", "harp", "pizz", "pulse", "pad", "sub", *DRUMS)
MARKS = {"theme": "*", "answer": "'"}

Written = list[tuple[BarSlot, str, str]]  # bar, chord symbols, key


def write_files(score: Score, layout_symbols: Written) -> None:
    (AUDIO / "score.txt").write_text(table(score, layout_symbols), encoding="utf-8", newline="\n")
    (AUDIO / "score.mid").write_bytes(midi(score, [slot for slot, _, _ in layout_symbols]))


def table(score: Score, written: Written) -> str:
    lines = [
        "Getting started with CodeMCP. 4/4. One line per part: beat, note, velocity in per cent, beats held.",
        "* theme, ' answer. A held note is listed in the bar where it starts.",
    ]
    beat = 0.0
    for bar, (slot, chord, key) in enumerate(written, 1):
        if slot.index == 0:
            count = sum(s.chapter == slot.chapter for s, _, _ in written)
            lines += ["", f"=== {slot.chapter}: {count} bars ==="]
        if slot.index == 0 or abs(slot.beat - beat) > 0.01:
            beat = slot.beat
            lines += ["", f"{FPS * 60 / beat:.1f} BPM"]
        if slot.beats != 4:
            lines += ["", f"{slot.beats}/4"]
        lines += ["", f"Bar {bar:3d}  {slot.chapter} {slot.index + 1:2d}  frame {slot.start:7.1f}  {slot.story:14s} {key:3s} {chord}"]
        here = [n for n in score.notes if slot.start - 0.5 <= n.frame < slot.end - 0.5]
        here.sort(key=lambda n: (ORDER.index(n.part), n.frame, n.midi))
        for part, group in groupby(here, key=lambda n: n.part):
            lines.append(f"    {part:7s}" + "  ".join(_cell(n, slot) for n in group))
    return "\n".join(lines) + "\n"


def _cell(n: Note, slot: BarSlot) -> str:
    beat = 1 + (n.frame - slot.start) / slot.beat
    if not n.midi:
        return f"{beat:.2f}/{n.v * 100:.0f}"
    return f"{beat:.2f} {name_of(n.midi)}{MARKS.get(n.role, '')}/{n.v * 100:.0f}/{n.frames / slot.beat:.1f}"


# --- MIDI --------------------------------------------------------------------------------------------


def _varlen(n: int) -> bytes:
    out = [n & 0x7F]
    while n := n >> 7:
        out.append(n & 0x7F | 0x80)
    return bytes(reversed(out))


def _text(kind: int, text: str) -> bytes:
    data = text.encode()
    return bytes([0xFF, kind]) + _varlen(len(data)) + data


def _track(events: list[tuple[int, int, bytes]]) -> bytes:
    data, now = b"", 0
    for tick, _, message in sorted(events):
        data += _varlen(tick - now) + message
        now = tick
    data += b"\x00\xff\x2f\x00"
    return b"MTrk" + struct.pack(">I", len(data)) + data


def _tick(frame: float, bars: list[BarSlot]) -> int:
    i = next((i for i, b in enumerate(bars) if frame < b.end), len(bars) - 1)
    return max(0, round((sum(b.beats for b in bars[:i]) + (frame - bars[i].start) / bars[i].beat) * TICKS))


def _voice(name: str, channel: int, programme: int, notes: list[tuple[Note, int]], bars: list[BarSlot]) -> bytes:
    events = [(0, 0, _text(0x03, name)), (0, 1, bytes([0xC0 | channel, programme]))]
    for n, key in notes:
        on = _tick(n.frame, bars)
        off = max(on + 1, _tick(n.frame + n.frames, bars))
        events.append((on, 3, bytes([0x90 | channel, key, max(1, min(127, round(n.v * 127)))])))
        events.append((off, 2, bytes([0x80 | channel, key, 0])))
    return _track(events)


def midi(score: Score, bars: list[BarSlot]) -> bytes:
    head = []
    story, beat, beats = "", 0.0, 0
    for bar in bars:
        tick = _tick(bar.start, bars)
        if bar.beats != beats:
            beats = bar.beats
            head.append((tick, 0, bytes([0xFF, 0x58, 4, beats, 2, 24, 8])))
        if abs(bar.beat - beat) > 0.01:
            beat = bar.beat
            head.append((tick, 0, b"\xff\x51\x03" + round(bar.beat / FPS * 1_000_000).to_bytes(3, "big")))
        if bar.story != story:
            head.append((tick, 1, _text(0x06, bar.story)))
            story = bar.story
    tracks = [_track(head)]
    for part, (programme, channel) in VOICES.items():
        tracks.append(_voice(part, channel, programme, [(n, n.midi) for n in score.notes if n.part == part], bars))
    drums = [(n, DRUM_KEYS[n.part]) for n in score.notes if n.part in DRUM_KEYS]
    tracks.append(_voice("percussion", DRUM_CHANNEL, 0, drums, bars))
    return b"MThd" + struct.pack(">IHHH", 6, 1, len(tracks), TICKS) + b"".join(tracks)
