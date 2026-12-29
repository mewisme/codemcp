"""The film clock. Every time in this folder is a film frame until the last moment."""

import json
from pathlib import Path

AUDIO = Path(__file__).resolve().parent
ROOT = AUDIO.parent
PUBLIC = ROOT / "public" / "audio"
STEMS = AUDIO / "stems"

TIMELINE = json.loads((ROOT / "timeline.json").read_text(encoding="utf-8"))
CUES: dict[str, int] = TIMELINE["cues"]
SHOTS: list[dict] = TIMELINE["shots"]
FPS = TIMELINE["fps"]
BEAT = TIMELINE["beat"]
BAR = TIMELINE["bar"]
BARS = TIMELINE["bars"]
FRAMES = TIMELINE["frames"]

SR = 48_000
SPF = SR // FPS
LENGTH = FRAMES * SPF


def at(bar: int, beat: float = 1.0) -> float:
    """Frame of a beat, both counted from one."""
    return (bar - 1) * BAR + (beat - 1) * BEAT


def bar_of(frame: float) -> int:
    return int(frame // BAR) + 1
