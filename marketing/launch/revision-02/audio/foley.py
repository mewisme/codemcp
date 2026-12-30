"""Things that are touched. Recorded wood, skin and brick, and small modal bodies for clay and stone.

Pitched objects are tuned to the harmony of their bar. Every sound here is short, close and quiet.
Returned as buses named after the seat they stand on.
"""

import json
from functools import cache

import numpy as np

from clock import BEAT, CUES, LENGTH, ROOT, SPF, SR
from dsp import Array, bandpass, highpass, lowpass
from fetch_samples import SAMPLES
from sampler import envelope, read_sample
from scipy.signal import resample_poly

WOOD = "VSCO 1 Percussion/varWood"
HOP, SPIN = 26, 40  # frames, from `tumble` in blender/shots.py


def hz(midi: float) -> float:
    return 440 * 2 ** ((midi - 69) / 12)


@cache
def recording(path: str) -> Array:
    """One recorded hit, trimmed to its onset and peak-normalised."""
    rate, x = read_sample(SAMPLES / path)
    env = envelope(x, rate, 0.001)
    x = x[max(0, int(np.argmax(env > 0.25 * env.max())) - round(0.001 * rate)) :]
    x = resample_poly(x, 160, 147, axis=0) if rate == 44100 else x
    x = x.copy()
    x[:24] *= np.linspace(0, 1, 24)[:, None]
    return x / np.abs(x).max()


def speeded(x: Array, ratio: float) -> Array:
    """Pitch and length changed together, as with a larger or smaller object."""
    t = np.arange(int((len(x) - 1) / ratio)) * ratio
    return np.stack([np.interp(t, np.arange(len(x)), x[:, c]) for c in range(2)], axis=1)


def body(modes: list[tuple[float, float, float]], contact: float, rng: np.random.Generator) -> Array:
    """A struck object: (hertz, level, seconds to -60 dB), softened by the contact time of the blow."""
    n = round(max(t for _, _, t in modes) * 1.1 * SR)
    t = np.arange(n) / SR
    out = np.zeros((n, 2))
    for f, level, t60 in modes:
        # A longer contact cannot excite modes above its own reciprocal.
        reach = 1 / (1 + (f * contact * 1.6) ** 2)
        for c in range(2):
            detune = 1 + rng.uniform(-0.0006, 0.0006)
            out[:, c] += np.sin(2 * np.pi * f * detune * t + rng.uniform(0, 0.4)) * level * reach * np.exp(-6.91 * t / t60)
    rise = max(8, round(contact * SR * 0.5))
    out[:rise] *= (np.sin(np.linspace(0, np.pi / 2, rise)) ** 2)[:, None]
    return out


def grit(seconds: float, lo: float, hi: float, decay: float, rng: np.random.Generator) -> Array:
    """The unpitched part of a contact."""
    x = bandpass(rng.standard_normal((round(seconds * SR), 2)), lo, hi)
    x = x * 0.6 + x.mean(axis=1, keepdims=True) * 0.7
    x *= np.exp(-np.arange(len(x)) / (decay * SR))[:, None]
    x[:12] *= np.linspace(0, 1, 12)[:, None]
    return x


class Bench:
    def __init__(self, seed: int) -> None:
        self.rng = np.random.default_rng(seed)
        self.buses = {name: np.zeros((LENGTH, 2)) for name in ("table", "left", "right", "far")}

    def put(self, x: Array, frame: float, peak_db: float, bus: str = "table") -> None:
        start = round(frame * SPF)
        n = min(len(x), LENGTH - start)
        self.buses[bus][start : start + n] += x[:n] * (10 ** (peak_db / 20) / np.abs(x).max())

    # --- objects ---------------------------------------------------------------------------------

    def ceramic(self, frame: float, peak_db: float, size: float = 1.0) -> None:
        """A coin of fired clay touching a glazed slab. The main mode is D7, softened."""
        r = self.rng
        base = hz(98) / size
        x = body(
            [(base * k * r.uniform(0.985, 1.015), a * r.uniform(0.6, 1.2), t) for k, a, t in
             ((1.0, 1.0, 0.070), (1.58, 0.7, 0.050), (2.35, 0.35, 0.035), (0.42, 0.8, 0.055))],
            0.00018, r,
        )
        g = grit(0.02, 1500, 7000, 0.0016, r)
        x[: len(g)] += g * 0.35
        self.put(lowpass(x, 6500), frame, peak_db)

    def settle(self, hit: int, peak_db: float) -> None:
        """The disc hops off the bell, lands 26 frames later and spins down on its rim.

        These are the times of `tumble` in blender/shots.py: the tilt dies over 40 frames while its direction
        turns through 9 half-circles, and each half-circle is one touch of the rim.
        """
        self.ceramic(hit + HOP, peak_db)
        for k in range(1, 9):
            done = 1 - (1 - k / 9) ** (1 / 0.55)
            self.ceramic(hit + HOP + SPIN * done, peak_db - 7 - 13 * done + self.rng.uniform(-1.5, 1.5), self.rng.uniform(0.97, 1.03))

    def mechanism(self, frame: float, peak_db: float) -> None:
        """The plunger of the bell returning on its spring."""
        r = self.rng
        x = speeded(recording(f"{WOOD}/log_drum/slitdrum3_p_3.wav"), 1.5)[: round(0.09 * SR)].copy()
        spring = body([(1830, 0.25, 0.05), (2460, 0.12, 0.04)], 0.0004, r)
        x[: len(spring)] += spring[: len(x)] * 0.5
        self.put(lowpass(x, 3200), frame, peak_db)

    def key(self, frame: float, peak_db: float, wide: bool = False) -> None:
        """A laptop key: a dull cap on a rubber dome, over in 40 ms, then a fainter return."""
        r = self.rng
        drum, take = r.integers(0, 3), r.integers(1, 4)
        cap = speeded(recording(f"{WOOD}/log_drum/slitdrum{drum}_ppp_{take}.wav"), r.uniform(1.25, 1.75) * (0.8 if wide else 1))
        cap = cap[: round(0.05 * SR)].copy()
        cap *= np.exp(-np.arange(len(cap)) / (0.012 * SR))[:, None]
        click = grit(0.012, r.uniform(1100, 1700), r.uniform(3400, 5200), r.uniform(0.0012, 0.0022), r)
        x = cap / np.abs(cap).max() * 0.7
        x[: len(click)] += click / np.abs(click).max() * r.uniform(0.45, 0.8)
        side = "left" if r.random() < 0.4 else "table"
        self.put(x, frame, peak_db, side)
        up = grit(0.01, 1500, 4800, 0.0010, r)
        self.put(up, frame + r.uniform(2.6, 4.2), peak_db - r.uniform(9, 13), side)

    def click(self, frame: float, peak_db: float, low: float = 520, travel: float = 4.5) -> None:
        """A pointer button: down and, a little later and lighter, up."""
        r = self.rng
        for when, level, tone in ((0.0, 0.0, 1.0), (travel, -7.0, 1.18)):
            x = body([(low * tone, 0.6, 0.022), (1650 * tone, 0.7, 0.012), (2900 * tone, 0.4, 0.008)], 0.0002, r)
            g = grit(0.008, 1200, 5000, 0.0009, r)
            x[: len(g)] += g * 0.5
            self.put(lowpass(x, 6000), frame + when, peak_db + level)

    def ink(self, frame: float, peak_db: float, bus: str) -> None:
        """Type touching paper: a recorded wooden tick, made small, on a breath of fibre."""
        r = self.rng
        take = r.integers(1, 4)
        x = speeded(recording(f"{WOOD}/wood_click_pp_{take}.wav"), r.uniform(1.25, 1.4))[: round(0.05 * SR)].copy()
        x *= np.exp(-np.arange(len(x)) / (0.008 * SR))[:, None]
        fibre = grit(0.03, 900, 3800, 0.006, r)
        x[: len(fibre)] += fibre / np.abs(fibre).max() * 0.35
        self.put(lowpass(x, 4200), frame, peak_db, bus)

    def stone(self, frame: float, note: float, peak_db: float, weight: float, bus: str = "table", damping: float = 1.0) -> None:
        """Two heavy ceramic pieces meeting. `weight` 1 is the big housing, 0 a small part."""
        r = self.rng
        f = hz(note)
        contact = 0.0006 + 0.0022 * weight
        x = body(
            [(f, 1.0, 0.34 * damping), (f * 1.5, 0.45, 0.24 * damping), (f * 2.52, 0.40, 0.16 * damping),
             (f * 4.1, 0.30, 0.09 * damping), (f * 6.3, 0.22, 0.05 * damping)],
            contact, r,
        )
        skin = recording(f"Percussion/BDrumNewhit_v2_rr{1 + int(r.integers(0, 2))}_Sum.wav")
        if weight > 0.5:
            thud = highpass(skin[: round(0.22 * SR)], 52) * np.exp(-np.arange(round(0.22 * SR)) / (0.06 * SR))[:, None]
            m = min(len(x), len(thud))
            x[:m] += thud[:m] / np.abs(thud).max() * 0.55 * weight
        g = grit(0.03, 500, 2600, 0.0045, r)
        x[: len(g)] += g / np.abs(g).max() * (0.42 - 0.12 * weight)
        self.put(x, frame, peak_db, bus)

    def stamp(self, frame: float, note: float, peak_db: float) -> None:
        """A brass die into clay: a muffled press with the token's own note in it."""
        r = self.rng
        self.stone(frame, note, peak_db, 0.35, damping=0.8)
        wood = speeded(recording(f"{WOOD}/log_drum/slitdrum1_mp_{1 + int(r.integers(0, 4))}.wav"), hz(note) / 295.0)
        self.put(lowpass(wood, 2600), frame, peak_db - 5)
        self.put(grit(0.10, 500, 2400, 0.022, r), frame + 5, peak_db - 19)

    def seal(self, frame: float, peak_db: float) -> None:
        """A seal pressed into paper, held, lifted."""
        r = self.rng
        self.stone(frame, 50, peak_db, 0.7, damping=0.7)
        crush = grit(0.16, 600, 3000, 0.035, r)
        crush *= (0.5 + 0.5 * np.abs(np.repeat(r.standard_normal((len(crush) // 240 + 1, 1)), 240, axis=0)[: len(crush)]))
        self.put(crush, frame + 1, peak_db - 16)
        self.ink(frame + 21, peak_db - 13, "table")

    def switch(self, frame: float, peak_db: float, bus: str, tone: float) -> None:
        """An old light switch: a small toggle in a wooden plate."""
        r = self.rng
        x = body([(430 * tone, 0.9, 0.045), (1180 * tone, 0.7, 0.022), (2350 * tone, 0.35, 0.012)], 0.0003, r)
        g = grit(0.012, 900, 4200, 0.0015, r)
        x[: len(g)] += g * 0.45
        self.put(lowpass(x, 5000), frame, peak_db, bus)

    def slide(self, start: int, end: int, peak_db: float) -> None:
        """Stone drawn over a table: overlapping grains of recorded brick, no pitch glide, no swell of air."""
        r = self.rng
        sources = [recording(f"Miscellania Raw/Misc 1/brick_scrape{k}.wav") for k in ("", "2")]
        n = (end - start) * SPF
        out = np.zeros((n + SR, 2))
        size = round(0.16 * SR)
        window = np.hanning(size)[:, None]
        for i in range(0, n - size // 2, size // 4):
            src = sources[int(r.integers(0, 2))]
            lo, hi = round(0.10 * SR), len(src) - size - round(0.12 * SR)
            a = int(r.integers(lo, hi))
            grain = src[a : a + size]
            out[i : i + size] += grain / (np.sqrt((grain**2).mean()) + 1e-6) * window
        out = lowpass(highpass(out[:n], 170), 1500, 2)
        t = np.linspace(0, 1, n)
        # The speed of `slide` in blender/shots.py: still moving when it meets the housing.
        speed = 4.32 * (t - t * t) + 0.616 * t**1.2
        speed /= speed.max()
        steps = np.interp(t, np.linspace(0, 1, 46), 1 + 0.22 * r.standard_normal(46))
        tail = np.clip((1 - t) * n / (0.012 * SR), 0, 1)
        out *= (speed * np.clip(steps, 0.4, 1.6) * tail)[:, None]
        self.put(out, start, peak_db)


def typing(bench: Bench) -> int:
    """The keys of the question on screen, at the frames on which the interface shows them."""
    keys = json.loads((ROOT / "audio-cues" / "typing.json").read_text(encoding="utf-8"))["keys"]
    for i, key in enumerate(keys):
        space = key["char"] == " "
        level = -27 + float(bench.rng.normal(0, 2.4)) + (1.5 if space else 0)
        if i in (0, len(keys) - 1):
            bench.key(key["f"], -24)
        else:
            # The picture knows whole frames, hands do not.
            bench.key(key["f"] + float(bench.rng.uniform(-0.35, 0.35)), float(np.clip(level, -33, -23)), wide=space)
    return len(keys)


def render() -> dict[str, Array]:
    b = Bench(20)
    c = CUES

    # Shot 1. The disc strikes the bell, drops to the table, and lies down.
    b.mechanism(c["ding1"] + 2.6, -26)
    b.settle(c["ding1"], -20)
    b.mechanism(c["ding2"] + 2.6, -26)
    b.settle(c["ding2"], -20)

    # Shot 2. The question.
    typing(b)
    b.click(c["send"], -20)
    b.ink(c["replyStart"], -29, "right")
    b.ink(c["replyEnd"], -32, "right")

    # Shot 3. The piece.
    b.slide(c["slideStart"], c["dock"], -25)
    b.stone(c["dock"], 48, -14, 1.0)

    # Shot 4. A call is a tick on the chat's side, its effect a tick on the editor's.
    for call, effect in (("callSearch", "searchResults"), ("callRead", "fileOpen"), ("callRefs", "refsResults")):
        b.ink(c[call], -25, "right")
        b.ink(c[effect], -27, "left")
    b.ink(c["callTest"], -25, "right")
    b.ink(c["testRun"], -28, "left")
    b.stone(c["testFail"], 59, -21, 0.2, "left", 0.6)

    # Shot 5. Two keys.
    b.stamp(c["stamp1"], 64, -14.5)
    b.stamp(c["stamp2"], 65, -13.5)
    b.ink(c["foundReply"], -28, "right")
    b.ink(c["callEdit"], -26, "right")

    # Shot 7. The page, the decision.
    b.ink(c["pageIn"], -31, "right")
    b.click(c["allow"], -17, low=440, travel=6)
    b.ink(c["diffLand"], -26, "left")
    b.ink(c["callRetest"], -27, "right")
    b.ink(c["retestRun"], -28, "left")
    b.ink(c["retestFirst"], -26, "left")
    b.ink(c["retestPass"], -24, "left")
    b.mechanism(c["dingOnce"] + 2.6, -27)
    b.settle(c["dingOnce"], -22)

    # Commit.
    b.ink(c["commitPlan"], -26, "right")
    b.seal(c["commitDone"], -14)

    # Clients: three materials, on the notes of the instruments that greet them, an octave lower.
    for i, (note, damping, level) in enumerate(((55, 0.9, -16.5), (59, 0.8, -16), (62, 1.15, -14.5))):
        b.stone(c[f"client{i + 1}"], note, level, 0.5, ("left", "table", "right")[i], damping)

    # Homes: the light finds one housing after another.
    for i, bus in enumerate(("left", "left", "right", "right")):
        b.switch(c[f"home{i + 1}"], -20 - 0.7 * i, bus, 1.06 - 0.04 * i)

    b.stone(c["titleWorkspace"], 52, -19, 0.5, "far")
    b.slide(3976, c["finalDock"], -33)
    b.stone(c["finalDock"], 43, -16, 0.95, damping=1.1)
    b.mechanism(c["dingFinal"] + 2.6, -31)
    return b.buses


def ambience() -> Array:
    """Night: a dark room and a clock. Day: the same room with a window. Both at the edge of hearing."""
    rng = np.random.default_rng(31)
    frames = np.arange(LENGTH) / SPF
    noise = rng.standard_normal((LENGTH + SR, 2))
    noise = noise * 0.8 + noise.mean(axis=1, keepdims=True) * 0.6
    night = lowpass(highpass(noise, 70), 260, 1)[SR:]
    day = lowpass(highpass(noise[:, ::-1], 180), 1300, 1)[SR:]
    drift = np.interp(frames, np.arange(0, 4600, 90), 1 + 0.12 * rng.standard_normal(52))
    rms = lambda x: x / np.sqrt((x**2).mean())
    to_night = np.interp(frames, [0, 14, 648, 860], [0, 1, 1, 0])
    # The air is most present while everything waits; the band covers it anyway elsewhere.
    to_day = np.interp(frames, [648, 880, CUES["freeze"] - 10, CUES["freeze"] + 30, CUES["allow"], CUES["dingOnce"], 4100, 4470], [0, 0.7, 0.7, 1.0, 1.0, 0.6, 0.6, 0])
    out = (rms(night) * to_night[:, None] * 10 ** (-62 / 20) + rms(day) * to_day[:, None] * 10 ** (-64 / 20)) * drift[:, None]

    clock = np.zeros((LENGTH, 2))
    for i, frame in enumerate(range(BEAT, CUES["ding2"], BEAT)):
        # Tick and tock are the two sides of one escapement. After the second bell it is not heard again.
        x = speeded(recording(f"{WOOD}/wood_click_pp_{1 + i % 2}.wav"), 1.12 if i % 2 == 0 else 0.98)[: round(0.07 * SR)].copy()
        x *= np.exp(-np.arange(len(x)) / (0.014 * SR))[:, None]
        start = frame * SPF
        clock[start : start + len(x)] += lowpass(x, 2600) * 10 ** ((-40 + 2 * (i % 2 == 0)) / 20) / np.abs(x).max()
    return out + clock
