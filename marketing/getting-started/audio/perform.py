"""Plays the score: every part, treated, seated in the room and added to its stem."""

import time
from collections.abc import Sequence
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import numpy as np

import rhythm
import sampler
import synth
from common import BUILD, LENGTH, MUSIC_STEMS, PARTS, Array, Score, bell_eq, db, highpass, shelf
from room import place

TMP = BUILD / "tmp"
WORKERS = 4
SAMPLED = ("piano", "vibes", "harp", "pizz", "viola", "cello")
SYNTHS = ("pad", "pulse", "lead", "sub")
HALVED = ("pad", "pulse", "piano")  # slow enough to be worth two processes


@dataclass(frozen=True)
class Chair:
    """How a part is treated between the instrument and its seat."""

    gain: float  # dB
    cut: float  # high-pass, Hz
    bells: tuple[tuple[float, float, float], ...] = ()  # Hz, dB, Q
    treble: tuple[float, float] = (0.0, 0.0)  # high shelf: Hz, dB


CHAIRS = {
    "piano": Chair(0.0, 35, ((300, -1.5, 0.8), (1700, 1.5, 0.6))),
    "pad": Chair(-7.0, 75, ((320, -3.0, 0.7),), (5000, -1.0)),
    "pulse": Chair(-5.0, 120, ((350, -1.0, 0.8),), (5000, -1.0)),
    "lead": Chair(-6.0, 150, ((2800, -1.0, 0.8),), (6000, -1.0)),
    "sub": Chair(-10.0, 26),
    "kick": Chair(-2.0, 32),
    "brush": Chair(-4.5, 220, ((7000, 1.0, 0.8),)),
    "shaker": Chair(-5.5, 800),
    "rim": Chair(-3.0, 180),
    "vibes": Chair(-6.0, 140, ((900, -1.0, 0.8),)),
    "harp": Chair(-4.0, 65, ((300, -1.5, 0.8),)),
    "pizz": Chair(-6.0, 70, ((260, -1.5, 0.8),)),
    "viola": Chair(-9.3, 110, ((400, -1.5, 0.7),)),
    "cello": Chair(-7.0, 60, ((280, -2.0, 0.7), (2800, 2.5, 0.8))),
    "air": Chair(0.0, 150),
}


@dataclass(frozen=True)
class Job:
    part: str
    half: int
    score: Score  # only the notes of this job


def _dry(job: Job) -> Array:
    if job.part == "air":
        return rhythm.air(job.score)
    if job.part in SAMPLED:
        return sampler.play(job.part, job.score.notes)
    if job.part in SYNTHS:
        return synth.play(job.part, job.score.notes)
    return rhythm.play(job.part, job.score.notes)


def _work(job: Job) -> tuple[Path, float]:
    """Runs in a worker. The bus goes through a file, because pickling it would hold it in memory three times."""
    began = time.perf_counter()
    chair = CHAIRS[job.part]
    bus = _dry(job)
    # One channel at a time: the filters work in double precision.
    for c in range(2):
        x = highpass(bus[:, c], chair.cut)
        for hz, gain, q in chair.bells:
            x = bell_eq(x, hz, gain, q)
        if chair.treble[1]:
            x = shelf(x, *chair.treble, high=True)
        x *= np.float32(db(chair.gain))
        bus[:, c] = x
    path = TMP / f"{job.part}-{job.half}.npy"
    np.save(path, place(bus, job.part))
    return path, time.perf_counter() - began


def _jobs(score: Score) -> list[Job]:
    """The slow parts first. Halves are cut in time, so round robins and phrases stay whole within each."""
    jobs = []
    for part in sorted(PARTS, key=lambda p: p not in HALVED):
        notes = tuple(sorted((n for n in score.notes if n.part == part), key=lambda n: (n.frame, n.midi)))
        if not notes and part != "air":
            continue
        middle = len(notes) // 2 if part in HALVED and len(notes) > 1 else len(notes)
        pieces: Sequence = (notes[:middle], notes[middle:]) if middle < len(notes) else (notes,)
        jobs += [Job(part, i, Score(piece, score.chords)) for i, piece in enumerate(pieces)]
    return jobs


def perform(score: Score) -> dict[str, Array]:
    """One float32 bus (LENGTH, 2) for each of MUSIC_STEMS, not normalised."""
    TMP.mkdir(parents=True, exist_ok=True)
    stems = {name: np.zeros((LENGTH, 2), np.float32) for name in MUSIC_STEMS}
    jobs = _jobs(score)
    seconds: dict[str, float] = {}
    with ProcessPoolExecutor(WORKERS) as pool:
        # `map` keeps the order, so the sums are the same whatever finishes first.
        for job, (path, spent) in zip(jobs, pool.map(_work, jobs)):
            stems[PARTS[job.part]] += np.load(path)
            path.unlink()
            seconds[job.part] = seconds.get(job.part, 0.0) + spent
    print("performed: " + ", ".join(f"{part} {s:.0f} s" for part, s in seconds.items()))
    return stems
