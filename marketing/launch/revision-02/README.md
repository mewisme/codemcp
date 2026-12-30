# Revision 02: "Once"

Published video: <https://youtu.be/71zWcGyt2Cw>

75.6 s, 16:9, native 60 fps. Blender renders the world, Remotion draws the interface and the type on it, Python performs the
score. `timeline.json` is the one clock of all three.

- [Treatment, screenplay, storyboard](docs/TREATMENT.md) and [contact sheet](docs/contact-sheet.jpg)
- [Integration contract](docs/CONTRACT.md), [what the product really does](docs/PRODUCT-TRUTH.md)
- [Music and sound](docs/AUDIO.md), [licences](docs/LICENSES.md), [QA report](docs/REPORT.md)

## Requirements

Node 22 or newer, pnpm, ffmpeg, Blender 5.3 with a GPU, Python 3 with `audio/requirements.txt`. Plates need 1.2 GB of disk at 1080p and 4.3 GB at 4K.

## Build

Run in `marketing/revision-02`, after `pnpm install` at the repository root. `blender` stands for the path of the Blender executable.

```sh
node demo/run.mjs                                   # the real bug, fix, tests and commit shown on screen
pnpm thumbnail                                      # docs/thumbnail.jpg, the YouTube cover
pnpm render:readme-cover                            # ../../../docs/images/codemcp-once-cover.jpg, with a play button
python audio/fetch_samples.py                       # CC0 instrument samples, then
python audio/render.py && python audio/analyse.py   # score, effects, stems, mix and their measurements

blender -b --python blender/render.py -- all --tracks                     # camera tracks only, seconds
blender -b --python blender/render.py -- all --height 1080 --samples 32   # plates for the preview
blender -b --python blender/render.py -- all --height 2160 --samples 32   # plates for the master

pnpm render:preview      # out/codemcp-once-1080p60.mp4
pnpm render:master       # out/codemcp-once-4k60.mp4
pnpm qa
```

At 4K, search Blender's output for `Shadow buffer full`: such frames may lack shadows. `shadow_pool_size` in `blender/render.py` is set to its
maximum for this reason. Plates that exist are skipped, so a stopped render continues where it was. **After changing a shot, delete its folder in
`plates/<height>/` (or pass `--force`) and write its tracks again.** Two shots can render side by side on a 16 GB GPU.

## Work on one part

```sh
blender -b --python blender/render.py -- ask --frames 2160,2345,2690 --out /tmp/look   # a few frames of one shot
blender blender/scenes/ask.blend                    # the editable scene, every move keyed
blender -b --python blender/render.py -- ask --save --tracks                           # write that scene again
pnpm render:shot ask                                # one shot, composited, silent
pnpm stills 100,900,2690                            # composited PNG frames in out/stills
pnpm plates                                         # then `pnpm dev` for Remotion Studio
```

## Layout

| Path | What |
|---|---|
| `timeline.json` | shots and every synchronised cue, in film frames |
| `blender/world.py` | geometry from the official monogram outline, materials, light, camera |
| `blender/shots.py` | staging and movement of the twelve shots |
| `blender/render.py` | bakes keyframes, renders plates and mattes, exports camera tracks |
| `src/surfaces/` | the interface: chat, editor, approval page |
| `src/Plate.tsx`, `src/lib/Surface.tsx` | projection of the interface on the slabs |
| `src/Titles.tsx`, `src/Lockup.tsx` | the film's words, the final mark |
| `audio/` | sampler, score, foley, room, mix, measurements |
| `demo/` | the checkout project with the real bug |

Plates, tracks, audio files and renders are generated and not in Git.
