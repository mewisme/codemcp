# Audio

75.6 s, 3 628 800 samples, 48 kHz, 24-bit stereo. Played by recorded instruments, mixed as one small group in one room.

## Concept

- **The bell is the plot.** One counter bell, B5, struck four times. At night it rings twice, over C major seventh and then
  A minor ninth: B is the seventh, then the ninth, and neither chord closes. At `dingOnce` it rings once and is the third of
  the first root-position G major in the film.
- **The motif is one note short.** D5, G5, F#5, E5, A5, and then nothing. The sixth note is B5, and no instrument ever plays
  it. Only the bell can complete the tune, and it does so at frame 2916.
- **A failed test is the bell again.** The marimba plays B4 twice, 72 frames apart, which is the distance from `ding1` to `ding2`.
- **Waiting is quiet.** The group stops on the fifth note. One violin holds that A5 until *Allow once* is pressed.
- **Effects are things being touched.** No whooshes, beeps, sub drops or noise risers. Pitched objects take a note of their chord.

## Form

Waltz, 100 BPM; a beat is 36 frames, a bar 108. Every note is in `audio/score.txt`, and `audio/score.mid` opens in any notation program.

| Bars | Shot | Harmony | Music | Effects |
|---|---|---|---|---|
| 1-3 | `twice` | C, Am9 | Two low string chords under the bell | Night room, a clock that stops at `ding2`; each disc hops, lands and spins down |
| 4-6 | `outside` | Em7, Cmaj7(#11), Am7 | Lone felt piano: five notes of the motif | 57 keys, one per typed character; send |
| 7-10 | `piece` | Am11, Bm7, Cmaj9, D6/9 | Bass climbs A, B, C; harp and strings; the waltz starts at `dock` | Stone slide, deep stone dock |
| 11-16 | `inside` | Em7, Cmaj9, Am7, D7, Bm7, C#m7b5 | Plucked clockwork; each call has its own answer | Ink ticks: calls right, effects left |
| 17-18 | `stamp` | F#m7b5/C, Bm7b5 | Bass falls C#, C, B; held strings | Two stamps, E then F. F is outside the key |
| 18-19 | `found` | Em/B, B7sus4 | Held chord | |
| 20 | `ask` | Em7 | The motif hurries with the token and is cut off at `freeze` | |
| 21-24 | `ask` | open | One held A5; D, E, F#, G, A, D, one at a time | Room tone |
| 25-27 | `ask`, `retest` | Am11, G/B, C6(#11), D7 | Bass climbs A, B, C, D. `diffLand`: three harp notes. `retestRun`: marimba. `retestPass`: the motif's fifth note over D7, then 78 frames of held chord | Mouse button at `allow`, ink ticks for the edit and each test |
| 28-31 | `once`, `commit` | G, D/F#, Em7, G/D | Everyone; the answer to the motif | The bell; seal press at `commitDone` |
| 32-34 | `any` | Cmaj9, Em7, D(add9) | Three arrivals, one to a bar: G, B, D, each fuller than the last | Three docks on the same notes, an octave lower |
| 35-36 | `homes` | G/B, Am7, G, D/F# | Four steps down: D, C, B, A; then a breath | Four light switches, left to right |
| 37-38 | `homes`, `lockup` | Em7, C6(#11), D7 | Piano alone, then joined | One small dock far back in the room at `titleWorkspace`, one quiet slide |
| 39-42 | `lockup` | G, C/G, G | Cadence; the last chord has no third until the bell gives it | Final dock |

## Instruments and seats

Audience view, left to right: harp, violins, piano, solo violin, bell, violas, cellos and double bass, marimba. Glockenspiel and
wood block sit at the back.

| Part | Source |
|---|---|
| Felt piano | Upright piano, the two softer of three layers, low-passed (about 3 kHz at medium touch) |
| Violins, violas, cellos, double bass, held | Section and solo sustains, two layers blended by dynamic |
| Held A5 | Solo violin, soft layer |
| Pizzicato, bass pizzicato, harp, marimba, glockenspiel | Plucked and struck samples, round robins where recorded |
| Wood block, clock, keys, ink, seal, dock body, slide | Recorded wood clicks, slit drum, bass drum skin and brick scrapes, reshaped |
| Counter bell | **Synthesised.** Nine inharmonic mode pairs, each pair slightly detuned, plus a contact tick |
| Ceramic and stone resonance, room air | **Synthesised**: short modal bodies, and filtered noise about 50 dB below full scale |

The sampler uses the nearest recording, equalises level and tunes by the partials that sound loudest. Takes whose partials
disagree by more than 12 cents are not used. Timing varies by at most 8 ms from a fixed seed; notes on a cue are exact.

## Mix

- Room: image-source reflections computed for each seat, one shared diffuse tail (about 1 s), and a longer hall (about 2.3 s)
  sent mostly from the strings. Reverb sends are cut below 140 Hz.
- Bus compression 1.7:1, limited in code to 2 dB. Its gain is applied to every stem.
- Stems are rounded to 24-bit integers. `music` = its seven stems, `sfx` = `foley` + `ambience`, and `music + sfx` is the sum
  before the limiter, exact to the last bit. `mix.wav` is that sum times the limiter gain: identical on 95 % of samples, and at
  most 1.1 dB lower on the peaks. **Use `mix.wav` in the film.** Do not play it together with the other two.

## Measured

From `audio/analyse.py`; loudness and peak also confirmed with ffmpeg's `ebur128`.

| | |
|---|---|
| Integrated loudness | -16.8 LUFS |
| True peak | -1.3 dBTP |
| `freeze` to `allow` | -25.2 LUFS; the held A5 stays within 2.1 dB |
| Build, step by step from 2592, 2700, 2772, 2838 | -20.9, -19.2, -17.1, -16.0 LUFS |
| From the bell to the end of `once` | -12.8 LUFS, 12.4 LU above the wait |
| Largest attack error on a cue | 2.4 ms (limit 8 ms) |
| Semitones sounding together | none, by the written score |
| Repeat render | identical SHA-256 for all files |

Not measured, because nothing sounds on them: `titleOrder`, `titleTwice`, `titleKey`, `titleSayOut`, `titleEditor`, `titleEditorOut`,
`titleOnce`, `titleOnceOut`, `testAllowed`, `commitAllowed`, `slideStart` (the slide begins from nothing) and `fadeOut`. `freeze` is checked as a stop: no note starts for 36 frames, and the
group is 12 dB lower half a second later.

## Not judged by ear

This was written, balanced and checked by measurement: levels, spectra, spectrograms, onsets, tuning. **Nobody has listened to it
yet.** Listen for these before release:

- whether the piano feels like felt or only sounds dull;
- the bell's colour, and whether the second strike is too sharp;
- joins inside the long violin A5 (bars 20 to 25), where one bow is crossfaded into the next and the level is held even;
- typing level against the piano, and the slide before `dock`;
- whether the wait is still audible on a phone, and the group from `dingOnce` on is not too loud after it;
- whether the arrival at `retestPass` is warm without giving the bell away.

Levels are the `gain` column of `CHAIRS` in `render.py`; effect levels are in `foley.py`; notes and velocities in `score.py`.

## Sources and licences

- [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE), commit `52ceb823`, by Versilian Studios (Sam Gossner); the upright
  piano by Simon Dalzell, Ivy Audio. Licence file read in the repository: **CC0 1.0**. Credit is not required; the authors ask for it.
- Salamander Grand was not needed. Music, bell and effects were made for this film.
- `audio/samples.json` lists the 405 files (541 MB) with SHA-256. They are not in this repository.

## Rebuild

Python 3.14 and about 600 MB for samples.

```sh
cd marketing/revision-02/audio
python -m venv I:/t/r2/venv
I:/t/r2/venv/Scripts/python -m pip install -r requirements.txt
I:/t/r2/venv/Scripts/python fetch_samples.py   # FILM_SAMPLES changes the folder, default I:/t/r2/samples
I:/t/r2/venv/Scripts/python render.py          # about 25 s
I:/t/r2/venv/Scripts/python analyse.py         # exits with 1 when a limit is broken
```

The score reads `timeline.json`; the key sounds read `audio-cues/typing.json`. Cues can move within their bar and the notes on
them follow. Moving a cue to another bar needs a change in `score.py`.
