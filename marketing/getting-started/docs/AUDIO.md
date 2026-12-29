# Audio

Original music for the whole film and quiet, tuned effects. No speech, vocal samples or lyrics. Everything is derived from
`src/timeline.json` and `audio/build/sounds.json`, so the numbers below move a little when the film does. They describe the build of
31 224 frames (8:40.4).

## Concept

- **One question, answered once.** The theme opens with a question and stops one note short of home. The note arrives when the page
  has been reloaded and the filter is still selected (`bld.refresh`), and once more under the last line (`end.line`).
- **Two halves meet.** In the intro the two parts of the mark are two notes, A and D, that join over the first full chord.
- **Quiet where a person reads or decides.** The codes and the grant (`cl.code`, `cl.scope`), the denied edit (`dec.deny`) and the first code
  review (`bld.filter`) are thinned to a few notes. The music holds its breath before the page reloads.
- **One long rise.** From `bld.tests` on, instruments join one after another until the tests pass. The refresh is the loudest place of the film.
- **One variation per chapter.** Each has its own key, instruments and texture. No bar is an exact copy of another.
- **Effects belong to the harmony.** Tuned effects take their notes from the chord that is sounding. There are no whooshes, risers or impacts.

## Theme

Over D major, in eighths; `.` prolongs, `|` is a bar line.

```text
asks      F#4 . . E4  A4 . . .  |  B4 . A4 .  E4 . . .
answers   B4 . . A4  F#4 . A4 . |  F#4 . . E4  A4 . . .  |  D5
```

`compose()` stops with an error if the theme comes home before the page is back.

**Signature:** F#5, E5, A4, D5 (degrees 3, 2, 5, 1): the theme's opening, and its last note. It is the `brand` effect, on vibraphone, piano and a
soft synth. In the intro it stops before the last note; in `close` it is complete.

## Form

4/4. Every chapter starts on a downbeat, and so do four moments of the picture: the halves meeting, the tests passing, the page being back and
the closing signature. The tempo between those points follows from a whole number of bars, with a short bar where that does not fit.

| Chapter | BPM | Key | Sound | Theme |
|---|---|---|---|---|
| `intro` | free, 95 | D | Pad, viola, cello; harp and pizzicato after the join | |
| `why` | 89 | D | Piano; a restless figure of pizzicato, pulse and wooden ticks; then harp, lead and cello | The question |
| `trip` | 90 | G | Harp out and back, pulse, pizzicato, viola | |
| `activate` | 92 | G to C | Piano, pizzicato, harp, vibraphone, soft drums | Question and answer, without the last note |
| `pick` | 87 | C | Harp, a little pizzicato and piano | |
| `claude` | 92 | C, A minor | Pulse, piano, vibraphone, harp; strings when the answer proves the connection | The question |
| `decide` | 86 | E minor, G | Piano, cello, vibraphone, pizzicato, harp and viola in turn, one for each permission | The question |
| `build` | 96 to 101 | E minor to D | Harp, pulse, pizzicato; then drums, strings and lead | The question, the answer without its last note, then home |
| `chatgpt` | 90 | F | Vibraphone, pad, pulse | The question |
| `cloudflare` | 93 | C to F | Harp, pulse, some piano | The question |
| `other` | 95 | F | Pizzicato in threes, vibraphone, light shaker | Its opening |
| `bearer` | 92 | A minor to G | Pizzicato, piano, wooden ticks | Its opening |
| `recover` | 88 | B minor to A | Harp, piano, viola | |
| `close` | 88, 82 | D | Piano, viola, cello, pad | The answer, home under the signature |

Percussion plays for about half of the film. All notes are in `audio/score.txt`; `audio/score.mid` opens in any notation program.

**When the film is recut:** a section that gets longer or shorter takes or drops written bars, and a beat or chapter without music of its own is
carried by its neighbour. `python audio/score.py` names those beats and lists faults in the writing. The beats `intro.mark`, `bld.run`, `bld.refresh`
and `end.line` carry cues and must exist.

## Instruments

| Stem | Part | Source |
|---|---|---|
| piano | Soft upright piano | Recorded. The decay is lengthened, and the hammer keeps some of its own brightness at the start of a note |
| synth | Pad, plucked pulse, lead, sub bass | Synthesised for this film (`synth.py`, `tape.py`) |
| percussion | Muted kick, brush, shaker, wooden tick | Recorded drum skin, cabasa, shaker, cajon, frame drum and wood, reshaped |
| texture | Harp, pizzicato, violas, cellos, vibraphone, air | Recorded. The air is a very quiet bed about 55 dB below full scale before mastering |

The synth voices are band-limited, with a moving four-pole filter, slow independent pitch drift, chorus on the pad, light saturation and
under 3 cents of tape wow. All parts share one room and one long, dark hall (`room.py`). Timing and velocity vary slightly, from fixed seeds.

## Effects

`pnpm sounds` writes `audio/build/sounds.json`, an array of `{ "at": frame, "kind": kind }`, from the plans of the chapters.

| Kinds | Sound |
|---|---|
| `click`, `key`, `toggle`, `tick` | Small contacts made from recorded wood, each one different |
| `open`, `send`, `connect`, `auth`, `request`, `success`, `error`, `turn` | One to three soft notes of the current chord, some with a light touch or paper |
| `allow`, `deny` | A click with a warm two-note figure; a click with one muted low note |
| `edit` | Two or three paper ticks and a small wooden note |
| `refresh` | A click, a leaf of paper, and one clear note when the page is back |
| `move` | Quiet cloth and paper, with no sweep |
| `join`, `brand` | The two notes of the mark; the signature |

- Events that come too close together are thinned out, to at most 12 in any second. Decisions, outcomes and the mark are never left out.
- `fader.py` sets each effect against the music at its place, within a small range per kind. A ringing effect fades when the next one comes.
- The music dips by 1.5 to 3.5 dB under decisions, outcomes and the mark, and by 3 dB before the page reloads.

## Build

Python 3.12 and about 400 MB for the samples. Run from `marketing/getting-started`:

```sh
python -m venv .venv
.venv/Scripts/python -m pip install -r audio/requirements.txt
.venv/Scripts/python audio/mix.py                     # everything, 2 to 6 minutes; exits with 1 when a limit is broken
.venv/Scripts/python audio/mix.py --fresh             # ignores the cached performance
.venv/Scripts/python audio/analyse.py --spectrogram   # measures the files again and draws them in audio/build/
.venv/Scripts/python audio/score.py                   # writes score.txt and score.mid, and lists faults in the writing
```

`--fixture-sounds` (for `mix.py` and `analyse.py`) replaces the real cues with a plausible list. `FILM_SAMPLES` moves the sample folder, which
is `audio/samples/` by default.

Output is 48 kHz, 24-bit stereo, exactly `frames * 800` samples:

- `public/audio/mix.wav`: the file for the film.
- `public/audio/mix.json`: `frames`, and the SHA-256 of the `timeline.json` and `sounds.json` it was made from. It is written last.
- `audio/build/stems/`: `piano`, `synth`, `percussion`, `texture`, their sum `music`, and `effects`. `music + effects` equals the mix bit for bit.

**After every change of the timeline or the cues, run `mix.py` again.** A build works on a frozen copy of both files. `analyse.py` fails when
the mix belongs to other files than the present ones, when anything has another length than the film, on more than 1.5 s of silence before the
last 1.5 s, and when a cue is missing, late or silent. `scripts/render.ts` refuses a stale mix.

Levels: parts in `CHAIRS` (`perform.py`), reverb in `PLACES` (`room.py`), effects in `LEVEL` (`effects.py`) and `RANGE` (`fader.py`), sections in
`score_bars.py`.

## Measured

| | |
|---|---|
| Integrated loudness, true peak | -16.0 LUFS, -1.7 dBTP (both confirmed with ffmpeg `ebur128`) |
| Loudness range | 5.6 LU |
| Loudest ten seconds | `bld.refresh` to `bld.result`, 0.4 LU above any other; from the first test to the success the music rises by 4.4 LU |
| `cl.code`, `cl.scope`, `bld.filter` | 3.5, 3.3 and 4.4 LU below the median of the film |
| `dec.deny`, the second before the reload | 3.6 LU below the median of their chapters |
| Largest change of the music within a second | 10.1 LU (limit 12) |
| Last ten seconds before the final 1.5 s | never below -18 LUFS |
| Cues | 402 asked for, 393 played, 9 lesser ones thinned out, none late or silent |
| Limiter | at most 1.9 dB, on 0.32 % of the samples |
| Semitones or minor ninths held together | none, by the written score |
| Most similar 4 s of sound | waveform correlation 0.62 (limit 0.90) |
| Clicks, dropouts | none found |

## Not judged by ear

This was written, balanced and checked by measurement. **Nobody has listened to it yet.** Listen for these before release:

- whether the pad feels warm and still on headphones: in one ear alone the level of a held note moves by at most about 4 dB, usually 1 to 2;
- whether the piano sounds natural with its longer decay and brighter hammers, most of all on loud notes;
- the balance of harp, pizzicato and piano where they play together;
- the held breath before the refresh, and whether the arrival after it feels earned and not too large;
- the first six seconds and the last ten, against the picture of the mark;
- `turn`, which lies under the music, and `key` and `tick`, which are meant to be just noticeable.

## Sources and licences

Both are CC0 1.0, by Versilian Studios; the licence files were read at these commits. Credit is not required.

- [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE), commit `52ceb823`
  ([licence](https://github.com/sgossner/VSCO-2-CE/blob/52ceb8232052f43e60090dbdccc6eff7d0252ac2/LICENSE)): harp, viola and cello sections, drum skin,
  small wood.
- [Versilian Community Sample Library](https://github.com/sgossner/VCSL), commit `7f9e4b50`
  ([licence](https://github.com/sgossner/VCSL/blob/7f9e4b50cf48d03092cbcb8091c77bc67cd81409/LICENSE)): Knight upright piano, vibraphone, small shaker,
  cabasa, cajon, frame drum.

`audio/samples.json` lists the files with their SHA-256. `fetch_samples.py` downloads and checks them; they are not in this repository.
Music, synthesisers and effects were made for this film.
