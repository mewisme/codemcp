"""Measures the rendered files. Prints loudness, peaks, balance, cue errors and the harmony of every bar.

Exits with 1 when a limit is broken.
"""

import sys

import numpy as np
from scipy.signal import butter, sosfiltfilt

from clock import BARS, CUES, FPS, LENGTH, PUBLIC, SHOTS, SPF, SR, STEMS, at, bar_of
from dsp import FULL, Array, integrated, loudness_curve, read_wav_int, section_loudness, to_db, true_peak
from render import SFX, STEM_NAMES
from score import CHORDS, Note, compose, name_of

problems: list[str] = []


def check(ok: bool, text: str) -> None:
    if not ok:
        problems.append(text)


# cue: (stem, low and high edge of the band that carries its attack), or None where the picture moves in silence.
SOUNDS: dict[str, tuple[str, float, float] | None] = {
    "ding1": ("bell", 800, 12000), "ding2": ("bell", 3500, 12000), "titleOrder": None, "titleTwice": None,
    "typeStart": ("foley", 300, 9000), "typeEnd": ("foley", 300, 9000), "send": ("foley", 300, 9000),
    "replyStart": ("foley", 300, 9000), "replyEnd": ("foley", 300, 9000), "slideStart": None,
    "dock": ("foley", 60, 3000), "titleConnect": ("pizz", 500, 9000), "pushThrough": ("pizz", 250, 9000),
    "callSearch": ("pizz", 400, 9000), "searchResults": ("pizz", 400, 9000), "callRead": ("pizz", 400, 9000),
    "fileOpen": ("foley", 300, 9000), "callRefs": ("pizz", 500, 9000), "refsResults": ("pizz", 400, 9000),
    "callTest": ("pizz", 400, 9000), "testAllowed": None, "testRun": ("mallets", 200, 9000),
    "testFail": ("mallets", 300, 9000), "stamp1": ("foley", 60, 9000), "stamp2": ("foley", 60, 9000), "titleKey": None,
    "foundReply": ("foley", 300, 9000), "foundReplyEnd": ("piano", 400, 9000), "callEdit": ("foley", 300, 9000),
    "tokenFall": ("pizz", 600, 9000), "freeze": None, "titleSay": None, "waitNote": ("piano", 200, 9000), "titleSayOut": None,
    "pageIn": ("piano", 200, 9000), "cursorIn": ("piano", 300, 9000), "cursorOnAllow": ("piano", 400, 9000),
    "allow": ("foley", 300, 9000), "diffLand": ("foley", 300, 9000), "callRetest": ("pizz", 400, 9000),
    "retestRun": ("foley", 300, 9000), "retestFirst": ("foley", 300, 9000), "retestPass": ("foley", 300, 9000), "titleEditor": None, "titleEditorOut": None,
    "dingOnce": ("bell", 800, 12000), "titleOnce": None, "titleOnceOut": None,
    "commitPlan": ("foley", 300, 9000), "commitAllowed": None, "commitDone": ("foley", 60, 9000),
    **{f"client{i}": ("foley", 60, 9000) for i in range(1, 4)}, **{f"home{i}": ("foley", 300, 9000) for i in range(1, 5)},
    "titleWorkspace": ("piano", 400, 9000), "finalDock": ("foley", 60, 9000), "flat": ("pizz", 700, 9000),
    "wordmark": ("pizz", 400, 9000), "titlePiece": ("mallets", 1000, 12000), "titleFree": ("pizz", 200, 9000),
    "dingFinal": ("bell", 800, 12000), "fadeOut": None,
}


def onset_error(x: Array, frame: int, lo: float, hi: float, early: float = 0.030) -> tuple[float, float]:
    """(milliseconds late, rise in dB) of the attack nearest to a cue.

    The attack is where the 1 ms envelope has gone a quarter of the way from the level before the cue to
    the peak after it. The window opens `early` seconds before the cue, so an early sound is seen as early.
    """
    centre = frame * SPF
    a = centre - round(0.25 * SR)
    part = np.pad(x, ((SR, SR), (0, 0)))[a + SR : centre + SR + round(0.25 * SR)]
    band = sosfiltfilt(butter(2, [lo, hi], "band", fs=SR, output="sos"), part, axis=0)
    env = np.sqrt(np.convolve((band**2).mean(axis=1), np.ones(48) / 48, "same"))
    zero = centre - a
    look = env[zero - round(early * SR) : zero + round(0.045 * SR)]
    before = float(np.median(env[zero - round((early + 0.015) * SR) : zero - round(early * SR)]))
    top = float(look.max())
    first = int(np.argmax(look > before + 0.25 * (top - before)))
    return (first / SR - early) * 1000, to_db(top) - to_db(before)


def cues(stems: dict[str, Array]) -> None:
    print("\nCUES  (error of the measured attack, limit 8 ms)")
    worst = 0.0
    for cue, frame in CUES.items():
        sound = SOUNDS[cue]
        if sound is None:
            continue
        # The key before the last one is only 33 ms away, so the window must not reach it.
        error, rise = onset_error(stems[sound[0]], frame, *sound[1:], early=0.012 if cue == "typeEnd" else 0.030)
        worst = max(worst, abs(error))
        check(abs(error) < 8, f"{cue} is {error:.1f} ms off")
        check(rise > 6, f"{cue} rises only {rise:.1f} dB")
        print(f"  {cue:15s} {frame:5d}  {sound[0]:10s} {error:+5.1f} ms   attack {rise:4.0f} dB")
    band = np.concatenate([stems[s] for s in ("strings", "pizz", "bass", "piano", "mallets")], axis=1)
    stop = CUES["freeze"] * SPF
    loud = lambda a, b: to_db(np.sqrt((band[a:b] ** 2).sum(axis=1).mean()))
    before, after = loud(stop - 9600, stop), loud(stop + 24000, stop + 33600)
    starts = [n for n in compose() if CUES["freeze"] - 0.5 <= n.frame < CUES["waitNote"]]
    check(not starts, "a note starts after the band has stopped")
    check(before - after > 10, "the freeze does not fall")
    print(f"  freeze           {CUES['freeze']}  no note starts for {CUES['waitNote'] - CUES['freeze']} frames; band {before:.1f} dB before, {after:.1f} dB half a second later")
    print(f"  worst {worst:.1f} ms; silent by design: {', '.join(c for c, s in SOUNDS.items() if s is None and c != 'freeze')}")


def loudness(mix: Array, music: Array, sfx: Array) -> None:
    whole, peak = integrated(mix), true_peak(mix)
    check(abs(whole + 16) < 1.0, f"integrated loudness {whole:.2f}")
    check(peak <= -1, f"true peak {peak:.2f}")
    print(f"MIX  {whole:.2f} LUFS integrated, {peak:.2f} dBTP")
    print("\nSHOTS           short-term (3 s) min / mean / max      music     sfx   (LUFS)")
    times, curve = loudness_curve(np.pad(mix, ((SR * 3 // 2, SR * 3 // 2), (0, 0))), 3.0)
    times = times - 1.5
    for s in SHOTS:
        a, b = s["from"], s["to"]
        part = curve[(times >= a / FPS) & (times < b / FPS)]
        row = [section_loudness(x, a * SPF, b * SPF) for x in (mix, music, sfx)]
        print(f"  {s['id']:8s} {a:4d}-{b:4d}   {part.min():6.1f} / {row[0]:6.1f} / {part.max():6.1f}      {row[1]:6.1f}  {row[2]:6.1f}")
    quiet = section_loudness(mix, CUES["freeze"] * SPF, CUES["allow"] * SPF)
    first, last = next((s["from"], s["to"]) for s in SHOTS if s["id"] == "once")
    once = section_loudness(mix, CUES["dingOnce"] * SPF, last * SPF)
    shot = section_loudness(mix, first * SPF, last * SPF)
    check(shot - quiet >= 10, "the wait is not 10 LU below `once`")
    print(f"  wait {CUES['freeze']}-{CUES['allow']} {quiet:.1f}; shot `once` {shot:.1f} ({shot - quiet:.1f} LU above); from the bell on {once:.1f} ({once - quiet:.1f} LU above)")
    strings = read_wav_int(STEMS / "strings.wav") / FULL
    spots = [round(f * SPF) for f in np.arange(CUES["freeze"] + 60, CUES["allow"] - 48, 12)]
    levels = [section_loudness(strings, s, s + SR * 4 // 5) for s in spots]
    check(max(levels) - min(levels) < 3, "the held violin is not level")
    print(f"  held A5 stays within {max(levels) - min(levels):.1f} dB from {CUES['freeze'] + 60} to {CUES['allow']}")
    steps = [CUES["allow"], round(at(26)), CUES["retestRun"], CUES["retestPass"], CUES["dingOnce"]]
    climb = [section_loudness(mix, a * SPF, (b - 7) * SPF) for a, b in zip(steps, [*steps[1:], last])]
    print("  build: " + ", ".join(f"{a} {v:.1f}" for a, v in zip(steps, climb)))
    check(all(a < b for a, b in zip([quiet, *climb], climb)), "the build does not rise at every step")
    end = np.abs(mix[-2 * SPF :]).max()
    check(end == 0, "the last two frames are not silent")
    print(f"  last second {to_db(np.abs(mix[-SR:]).max()):.1f} dB peak, last two frames {'silent' if end == 0 else 'NOT silent'}")


def balance(name: str, x: Array) -> str:
    edges = (20, 60, 120, 250, 500, 1000, 2000, 4000, 8000, 20000)
    size = 1 << 14
    frames = x.mean(axis=1)[: len(x) // size * size].reshape(-1, size) * np.hanning(size)
    power = (np.abs(np.fft.rfft(frames, axis=1)) ** 2).mean(axis=0)
    hz = np.arange(len(power)) * SR / size
    parts = np.array([power[(hz >= a) & (hz < b)].sum() for a, b in zip(edges, edges[1:])])
    parts = 10 * np.log10(np.maximum(parts / parts.sum(), 1e-9))
    return f"  {name:10s} " + " ".join(f"{p:6.1f}" for p in parts)


def spectrum(files: dict[str, Array]) -> None:
    print("\nBALANCE  (dB of the whole)   20-60  -120   -250   -500    -1k    -2k    -4k    -8k   -20k")
    for name, x in files.items():
        print(balance(name, x))


def tail(n: Note) -> float:
    """Frames for which a note is honestly heard, written length or its own decay, whichever ends first."""
    natural = {"pizz_violin": 22, "pizz_viola": 28, "pizz_cello": 34, "marimba": 34, "glock": 60, "wood": 5, "bass": 70}
    return min(n.frames, natural.get(n.part, n.frames))


FOLEY = (("dock", "C3"), ("testFail", "B3"), ("stamp1", "E4"), ("stamp2", "F4"), ("commitDone", "D3"), ("client1", "G3"),
         ("client2", "B3"), ("client3", "D4"), ("titleWorkspace", "E3"), ("finalDock", "G2"))
# Where a semitone is wanted: the bell against C in the night, and the second, wrong key.
INTENDED = ((CUES["ding1"], 324, "ding1 and ding2, B against C"), (CUES["stamp1"], CUES["foundReply"] + 18, "stamp1 and stamp2, E against F"))


def harmony() -> None:
    from score import pitch

    notes = [n for n in compose() if n.part != "wood"]
    notes += [Note("bell", 83, CUES[c], f, v) for c, f, v in (("ding1", 72, 0.8), ("ding2", 120, 0.9), ("dingOnce", 100, 1.0), ("dingFinal", 200, 0.6))]
    notes += [Note("foley", pitch(p), CUES[c], 16, 0.4) for c, p in FOLEY]

    print("\nHARMONY  (every pitched note, low to high; * outside the written chord)")
    spans = [(at(b, q), symbol, {name_of(pitch(t + "4")).rstrip("0123456789") for t in tones.split()}) for b, q, symbol, tones in CHORDS]
    for bar in range(1, BARS + 1):
        texts = []
        for i, (start, symbol, tones) in enumerate(spans):
            end = spans[i + 1][0] if i + 1 < len(spans) else at(BARS + 1)
            a, b = max(start, at(bar)), min(end, at(bar + 1))
            if a >= b:
                continue
            here = sorted({n.midi for n in notes if a - 3 <= n.frame < b - 3})
            names = [name_of(m) + ("" if name_of(m).rstrip("0123456789") in tones else "*") for m in here]
            texts.append(f"{symbol}: {' '.join(names) or '(held)'}")
            for n in names:
                check("*" not in n, f"bar {bar}: {n[:-1]} is not in {symbol}")
        print(f"  {bar:2d}  " + "  |  ".join(texts))

    print("\nSEMITONES  (minor second or minor ninth, heard together for more than 6 frames)")
    seen: dict[str, list[str]] = {}
    for i, a in enumerate(notes):
        for b in notes[i + 1 :]:
            gap = abs(a.midi - b.midi)
            start, end = max(a.frame, b.frame), min(a.frame + tail(a), b.frame + tail(b))
            if gap not in (1, 13) or end - start <= 6:
                continue
            reason = next((why for x, y, why in INTENDED if x - 2 <= start < y), None)
            low, high = sorted((a, b), key=lambda n: n.midi)
            text = f"bar {bar_of(start)} at {start:.0f}: {low.part} {name_of(low.midi)} / {high.part} {name_of(high.midi)}, {end - start:.0f} frames"
            seen.setdefault(reason or "UNINTENDED", []).append(text)
            check(reason is not None, f"semitone, {text}")
    for reason, texts in seen.items():
        print(f"  {reason}: {len(texts)}")
        for t in texts:
            print(f"      {t}")
    if not seen:
        print("  none")

    wide: dict[str, set[str]] = {}
    for i, a in enumerate(notes):
        for b in notes[i + 1 :]:
            start, end = max(a.frame, b.frame), min(a.frame + tail(a), b.frame + tail(b))
            if abs(a.midi - b.midi) in (11, 23) and end - start > 6:
                pair = "/".join(name_of(m) for m in sorted((a.midi, b.midi)))
                wide.setdefault(pair, set()).add(str(bar_of(start)))
    print("  major sevenths (chord colour, listed for the record): " + "; ".join(f"{k} bar {', '.join(sorted(v, key=int))}" for k, v in wide.items()))

    ring = CUES["dingOnce"]
    others = [n for n in notes if n.midi == 83 and n.part != "bell"]
    check(not others, "an instrument plays the bell's note")
    roots = [at(b, q) for b, q, symbol, _ in CHORDS if symbol == "G" and at(b, q) < ring]
    check(not roots, "root-position G before the bell")
    print(f"  B5 is played by the bell only: {not others}; first root-position G major at {ring}: {not roots}")


def main() -> int:
    whole = {n: read_wav_int(PUBLIC / f"{n}.wav") for n in ("mix", "music", "sfx")}
    ints = {n: read_wav_int(STEMS / f"{n}.wav") for n in STEM_NAMES}
    for name, x in {**whole, **ints}.items():
        check(len(x) == LENGTH, f"{name} has {len(x)} samples")
    check(np.array_equal(whole["music"], sum(v for k, v in ints.items() if k not in SFX)), "music is not the sum of its stems")
    check(np.array_equal(whole["sfx"], sum(ints[k] for k in SFX)), "sfx is not the sum of its stems")
    both = whole["music"] + whole["sfx"]
    touched = np.abs(whole["mix"] - both).max(axis=1) > 1
    print(f"FILES  {len(whole) + len(ints)} files of {LENGTH} samples ({LENGTH / SR} s); mix = music + sfx on {100 - touched.mean() * 100:.3f} % of samples, limiter on the rest")
    files = {k: v / FULL for k, v in whole.items()}
    stems = {k: v / FULL for k, v in ints.items()}
    loudness(files["mix"], files["music"], files["sfx"])
    spectrum({**files, **stems})
    cues(stems)
    harmony()
    print("\n" + ("OK: every limit is met" if not problems else "PROBLEMS\n  " + "\n  ".join(problems)))
    return 1 if problems else 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
