"""The narrated version: speaks script/narration.json with Kokoro-82M and lays it over the music and effects stems.

    python audio/voice.py        # after mix.py; writes public/audio/mix-voice.wav and captions/*.voice.en.srt and .vtt
    python audio/voice.py --check [file.json]   # only says whether every line fits, for all beats or those in the file

narration.json maps a beat to its steps, `[[seconds, text], ...]`: each text is spoken when the picture reaches that step,
`seconds` after the beat starts. A step's text must end before the next one; a text that is too long is spoken a little
faster, and refused beyond 1.15.
"""
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.signal import butter, resample_poly, sosfiltfilt

ROOT = Path(__file__).resolve().parent.parent
LINES = ROOT / "audio" / "build" / "voice"
STEMS = ROOT / "audio" / "build" / "stems"
RATE = 48_000
VOICE = "af_heart"
LEAD, GAP, TAIL = 0.15, 0.1, 0.12  # after a step appears, between two steps, before the beat ends
# Spelled as phonemes so the names come out right.
SAY = {"CodeMCP": "[CodeMCP](/kˈOd ˌɛmsˌipˈi/)", "MCP": "[MCP](/ˌɛmsˌipˈi/)", "OAuth": "[OAuth](/ˈOˌɔθ/)", "VS Code": "[VS](/vˌiˈɛs/) Code"}


def spoken(text: str) -> str:
    names = sorted(SAY, key=len, reverse=True)
    return re.sub(r"\b(" + "|".join(map(re.escape, names)) + r")\b", lambda m: SAY[m[1]], text)


def speak(pipeline, text: str, speed: float) -> np.ndarray:
    x = np.concatenate([part.audio.numpy() for part in pipeline(spoken(text), voice=VOICE, speed=speed, split_pattern=None)])
    loud = np.flatnonzero(np.abs(x) > 0.004)
    x = resample_poly(x[max(0, loud[0] - 480): loud[-1] + 1440], 2, 1)
    fade = np.linspace(0, 1, 240)
    x[:240] *= fade
    x[-240:] *= fade[::-1]
    return x


def line(box: dict, beat_id: str, text: str, room: float) -> tuple[np.ndarray, float]:
    for speed in (1.0, 1.05, 1.1, 1.15):
        key = hashlib.sha256(json.dumps([text, VOICE, speed, SAY]).encode()).hexdigest()[:16]
        wav = LINES / f"{key}.wav"
        if not wav.exists():
            if "pipeline" not in box:
                from kokoro import KPipeline
                box["pipeline"] = KPipeline(lang_code="a", repo_id="hexgrad/Kokoro-82M")
            sf.write(wav, speak(box["pipeline"], text, speed), RATE, subtype="PCM_24")
        x, _ = sf.read(wav)
        if len(x) / RATE <= room:
            return x, len(x) / RATE
    raise ValueError(f"{beat_id}: {len(x) / RATE:.1f} s of speech for {room:.1f} s of room, shorten or move: {text}")

def lines(box: dict, timeline: dict, words: dict) -> list[tuple[float, np.ndarray, str]]:
    """Every step's (start in the film, speech, text), or all the reasons why some do not fit."""
    cues, errors = [], []
    for beat in timeline["beats"]:
        if beat["id"] not in words:
            continue
        first, end = beat["from"] / timeline["fps"], beat["to"] / timeline["fps"]
        steps = words[beat["id"]]
        for i, (at, text) in enumerate(steps):
            start = first + at + LEAD
            limit = first + steps[i + 1][0] + LEAD - GAP if i + 1 < len(steps) else end - TAIL
            try:
                cues.append((start, line(box, f"{beat['id']}+{at}", text, limit - start)[0], text))
            except ValueError as e:
                errors.append(str(e))
    if errors:
        raise SystemExit("\n".join(errors))
    return cues


def envelope(voice: np.ndarray) -> np.ndarray:
    """1 while somebody speaks, with a short lead and a slow release so the music does not pump."""
    step = RATE // 100
    on = np.array([np.sqrt(np.mean(voice[i:i + step] ** 2)) > 0.006 for i in range(0, len(voice), step)], float)
    for i in range(len(on) - 1, 0, -1):
        on[i - 1] = max(on[i - 1], on[i] - 0.05)
    for i in range(1, len(on)):
        on[i] = max(on[i], on[i - 1] - 0.018)
    return np.interp(np.arange(len(voice)), np.arange(len(on)) * step, on)


def loudness(path: Path) -> tuple[float, float]:
    log = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(path), "-af", "ebur128=peak=true", "-f", "null", "-"],
                         capture_output=True, text=True, check=True).stderr
    return float(re.findall(r"I:\s+(-?[\d.]+) LUFS", log)[-1]), float(re.findall(r"Peak:\s+(-?[\d.]+) dBFS", log)[-1])


def stamp(seconds: float, dot: str) -> str:
    ms = round(seconds * 1000)
    return f"{ms // 3600000:02}:{ms // 60000 % 60:02}:{ms // 1000 % 60:02}{dot}{ms % 1000:03}"


def main() -> None:
    check = sys.argv[1:2] == ["--check"]
    timeline = json.loads((ROOT / "src" / "timeline.json").read_text("utf8"))
    source = Path(sys.argv[2]) if check and len(sys.argv) > 2 else ROOT / "script" / "narration.json"
    words = json.loads(source.read_text("utf8"))
    LINES.mkdir(parents=True, exist_ok=True)
    silent = [b["id"] for b in timeline["beats"] if b["id"] not in words]
    if silent and len(sys.argv) < 3:
        raise SystemExit(f"beats without narration: {silent}")
    spoken_lines = lines({}, timeline, words)
    if check:
        print(f"{len(spoken_lines)} steps fit")
        return
    music, _ = sf.read(STEMS / "music.wav")
    effects, _ = sf.read(STEMS / "effects.wav")
    if len(music) != timeline["frames"] * RATE // timeline["fps"]:
        raise SystemExit("the stems belong to another cut: run python audio/mix.py first")
    voice, cues = np.zeros(len(music)), []
    for start, x, text in spoken_lines:
        at = round(start * RATE)
        voice[at:at + len(x)] += x
        cues.append((start, start + len(x) / RATE, text))
    voice = sosfiltfilt(butter(2, 80, "highpass", fs=RATE, output="sos"), voice)
    # Gentle compression, then every part at a known level.
    level = np.sqrt(sosfiltfilt(butter(1, 8, fs=RATE, output="sos"), voice ** 2).clip(1e-9))
    voice *= np.minimum(1, (0.09 / level) ** 0.35)
    voice *= 10 ** (-19 / 20) / np.sqrt(np.mean(voice[np.abs(voice) > 0.01] ** 2))
    duck = envelope(voice)
    bed = music * 10 ** ((-5.0 - 9.0 * duck) / 20)[:, None] + effects * 10 ** ((-2.0 - 3.0 * duck) / 20)[:, None]
    mix = bed + voice[:, None]
    out = ROOT / "public" / "audio" / "mix-voice.wav"
    sf.write(out, mix.astype(np.float32), RATE, subtype="FLOAT")
    # To -16 LUFS, with a soft ceiling so peaks stay under -1.5 dBTP.
    for _ in range(2):
        mix *= 10 ** ((-16 - loudness(out)[0]) / 20)
        ceiling, knee = 10 ** (-2.2 / 20), 10 ** (-6 / 20)
        over = np.abs(mix) > knee
        mix[over] = np.sign(mix[over]) * (knee + (ceiling - knee) * np.tanh((np.abs(mix[over]) - knee) / (ceiling - knee)))
        sf.write(out, mix.astype(np.float32), RATE, subtype="FLOAT")
    sf.write(out, mix, RATE, subtype="PCM_24")
    sf.write(STEMS / "voice.wav", voice, RATE, subtype="PCM_24")
    captions = ROOT / "captions"
    srt = "\n".join(f"{i}\n{stamp(a, ',')} --> {stamp(b, ',')}\n{text}\n" for i, (a, b, text) in enumerate(cues, 1))
    (captions / "codemcp-getting-started.voice.en.srt").write_text(srt, "utf8", newline="\n")
    vtt = "\n".join(f"{stamp(a, '.')} --> {stamp(b, '.')}\n{text}\n" for a, b, text in cues)
    (captions / "codemcp-getting-started.voice.en.vtt").write_text("WEBVTT\n\n" + vtt, "utf8", newline="\n")
    i, peak = loudness(out)
    under = 20 * np.log10(np.sqrt(np.mean(voice[duck > 0.99] ** 2)) / np.sqrt(np.mean((music * 10 ** (-14 / 20))[duck > 0.99] ** 2)))
    print(f"{len(cues)} steps, {i:.1f} LUFS, {peak:.1f} dBTP, voice {under:.0f} dB above the music while speaking")


if __name__ == "__main__":
    sys.exit(main())
