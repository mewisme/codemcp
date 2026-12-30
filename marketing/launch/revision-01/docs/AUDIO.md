# Soundtrack — "Keep the keys"

`node scripts/audio.ts` renders `public/audio/soundtrack.wav`: 75.000 s, stereo, 48 kHz, 24-bit PCM, about -15 LUFS
integrated with true peak at or below -1 dBTP. The render is deterministic (all noise is seeded).

## Composition

An original piece for this film: D major, 96 BPM, 4/4, 30 bars, on the same frame grid as the picture
(`src/timeline/timeline.ts`).

| Bars | Film | Music |
|---|---|---|
| 1–3 | Middleware | Dry knocks that double their pace over a rising minor second; hard cut at 5 s, a low breath |
| 4–6 | One line | Pad opens; electric piano states the motif |
| 7–13 | Ask, Investigate | Soft pulse that gains backbeat, bass movement and arpeggio |
| 14–16 | Two tools | Drums leave; heartbeat and keys |
| 17–21 | The gate | The band stops at the gate; held tone, slow heartbeat, reverse swell, soft hit on the tap, full groove |
| 22–24 | Green | Resolving melody |
| 25–26 | Anywhere | An accent on each of the four beat cuts |
| 27–30 | Keep the keys | One D chord ringing out; the fade ends on the last sample |

The sonic signature (cue kind `sonic`) is three notes, A – E – F♯.

## Synthesis

Everything is computed sample by sample in `src/audio/`; there are no samples, loops, presets or third-party audio.

- Pads: detuned band-limited soft saw, low-passed. Electric piano: two-operator FM with a faint tine partial.
- Bass, kick, percussion: sine partials and filtered seeded noise.
- Space: an 8-line feedback delay network reverb with diffused input.
- Sound effects: one renderer per cue kind (`sfx.ts`), placed from each scene's `cues.ts`.
- Master: 28 Hz high-pass, 15.5 kHz low-pass, BS.1770 loudness normalisation, 4× oversampled look-ahead limiter.

## Licensing

The music and sound effects are generated entirely by the code in this repository and are released with it under the
MIT licence.
