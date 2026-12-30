# Getting started: "From chat to a working feature"

Published video: <https://youtu.be/dvyUQpAX8Hc>

An English tutorial film for people who want to vibe code with the AI chat they already use. 1920 x 1080, native 60 fps, about eight and a half minutes.
The main version has no voice: picture, on-screen type, music and effects tell everything, and it works muted. A second, narrated version
puts an English voice-over (Kokoro-82M, Apache-2.0) over the same picture and music. It loads no screenshots: every window in it is
a live React component, recreated and simplified for clarity.

- [Storyboard and screenplay](docs/STORYBOARD.md), [contact sheet](docs/contact-sheet.jpg), [chapters](captions/chapters.txt), [transcript](captions/transcript.md)
- [Production notes](docs/PRODUCTION.md): which client fits which connection, what is real and what is redrawn, what nobody verified
- [Production contract](docs/CONTRACT.md), [music and sound](docs/AUDIO.md), [credits and licences](docs/LICENSES.md), [QA report](docs/REPORT.md)

## Requirements

Node 24 or newer, pnpm, `ffmpeg` and `ffprobe` on `PATH`. For the sound: Python 3.12 with `audio/requirements.txt`, and 1 GB for the samples.
Blender 5.3 only for the two halves of the mark in the intro; without its frames the film draws them itself.

## Build

Run in `marketing/getting-started`, after `pnpm install` at the repository root.

```sh
pnpm thumbnail                    # docs/thumbnail.jpg, the YouTube cover
pnpm render:readme-cover          # ../../docs/images/codemcp-getting-started-cover.jpg, with a play button
python audio/fetch_samples.py     # CC0 instrument samples, once
node blender/plates.ts            # public/plates/intro, once; BLENDER names the program if it is not on PATH

pnpm timeline                     # script/screenplay.json -> src/timeline.json
pnpm sounds                       # every click and arrival of the scenes -> audio/build/sounds.json
python audio/mix.py               # music, effects, stems, public/audio/mix.wav and mix.json
python audio/analyse.py           # loudness, peaks, length, repetition
pnpm captions                     # captions/: SRT, VTT, transcript, chapters
pnpm check                        # the rules below

pnpm render:master                # out/codemcp-getting-started-1080p60.mp4
pnpm render:sound                 # only a new mix under the picture of the last master
pnpm qa                           # the finished master
```

Rendering with sound stops when the mix was made from another timeline or other sounds. Run `pnpm sounds` and `python audio/mix.py` then.

## Work on one part

```sh
pnpm dev                                     # Remotion Studio, the film and every chapter
pnpm render:chapter claude                   # one chapter, silent, 30 fps, out/chapters/claude.mp4; --60 or --half for the other profiles
pnpm stills cl.code+3,bld.refresh+5,900      # `beat+seconds` or a film frame of 1/60 s, out/stills
pnpm render:draft                            # the whole film, 960 x 540 at 30 fps, out/draft.mp4
pnpm render:preview                          # the whole film, 1080p at 30 fps, out/preview.mp4
pnpm contact-sheet                           # every beat once, docs/contact-sheet.jpg
```

Reading time belongs to the screenplay: change `seconds` there, then run everything from `pnpm timeline` to `pnpm check` again. The scenes
follow by themselves, as they place everything with `at("beat", seconds)`.

## Checks

| Command | What it finds |
|---|---|
| `pnpm check` | old generated files; pictures other than brand marks and Blender plates; time that is not the film's clock; sounds outside their chapter; anything like a secret, an e-mail address or a private path. Warns about text with too little reading time. One second |
| `pnpm check:text` | text that is cut or leaves its box, and text to read under 22 px, in a headless browser every 2 seconds of film. `--chapter claude,decide`, `--every 0.5` |
| `pnpm check:profiles intro` | that 540p at 30 fps, 1080p at 30 fps and 1080p at 60 fps show the same picture at the same moment, with one chapter |
| `pnpm demo:check` | that the recorded edits really build the feature: tests, and the page in Chrome with a reload |
| `pnpm typecheck` | types |
| `pnpm qa` | the master: format, every frame, loudness, silence, captions, chapters |

`data-small` on an element tells `check:text` that it and all inside is scenery, not to be read; `data-crop` that whatever
cuts text in it, also deeper inside, does so on purpose. Inside a `Screen` only text outlined by a mark must be 22 px. The fixtures `check` accepts are those in the contract.

## Demo

`demo/task-board` is the project of the film before the feature: `npm start` and `npm test` there. `demo/feature.mjs` holds the requested edits.

`pnpm demo:record` lets real MCP clients work on it through the real extension and overwrites `demo/recorded/`, the data that the interfaces
show. It runs in throw-away VS Code windows and opens no tunnel. It has been run on Windows only, needs Git, npm and the network, a VS Code from
`node integration-tests/run.mjs --versions 1.151.1` at the repository root, and the extension: `CODEMCP_FILM_VSIX=<vsix>`, otherwise the local
build in `extensions/codemcp`. [capture.md](docs/research/capture.md) says what the record proves.

## Layout

| Path | What |
|---|---|
| `script/screenplay.json` | every instruction and its reading time |
| `src/chapters/<id>/` | one folder per chapter: `index.tsx` the picture, `plan.ts` the frames that picture and sound share |
| `src/surfaces/` | the interfaces: VS Code, the CodeMCP pages, approvals, chats and provider pages, the task board |
| `src/ui/`, `src/lib/` | windows, camera, cursor, type, the mark; clock, timeline, colours |
| `demo/` | the task board, the requested edits, the recorder and its record |
| `audio/` | score, instruments, effects, mix, measurements |
| `blender/` | the scene of the two halves |
| `captions/` | SRT, VTT, transcript, chapters |
| `scripts/` | timeline, sounds, captions, rendering, checks |

Renders, samples, plates, stems and the mixes are generated and not in Git.

## Narrated version

```sh
pip install -r audio/requirements-voice.txt   # once
python audio/voice.py                          # script/narration.json -> public/audio/mix-voice.wav, captions/*.voice.en.*
pnpm render:voice                              # out/codemcp-getting-started-1080p60-voice.mp4
```

`script/narration.json` lists, per beat, what is said at each step: `[[seconds into the beat, text], ...]`, so a sentence is spoken when
the picture reaches it. `voice.py` refuses a text that does not end before the next step; `python audio/voice.py --check` only tests that.
