# CodeMCP launch film — "Keep the keys"

A 75-second, 16:9, native 60 FPS product film built in [Remotion](https://remotion.dev). Every frame is a pure function of
its frame number; the soundtrack is synthesised from code. This folder is the `codemcp-film-revision-01` package of the root
pnpm workspace; the product build does not use it.

## Deliverables

| File | What |
|---|---|
| `out/codemcp-launch-4k60.mp4` | Master, 3840×2160, H.264, AAC 48 kHz stereo |
| `out/codemcp-launch-1080p60.mp4` | Preview, 1920×1080 |
| `docs/cover.jpg` | Cover image, 3840×2160: thumbnail, social card, video poster |
| `docs/contact-sheet.jpg` | 24 representative frames |
| `docs/CREATIVE.md` | Concept, screenplay, storyboard |
| `docs/AUDIO.md` | Composition, synthesis, licensing |
| `docs/LICENSES.md` | Third-party assets and tools |
| `docs/REPORT.md` | Production and QA report |

Published video: <https://youtu.be/bZFc7Q0v4Qk>

`out/` is not committed: render it again with the commands below.

## Setup

Node 22.18+ (the scripts run TypeScript directly), pnpm, and `ffmpeg`/`ffprobe` on `PATH`. Remotion downloads its own
headless Chrome on first render.

```sh
pnpm install --frozen-lockfile   # at the repository root
cd marketing/revision-01
```

## Commands

Run these in `marketing/revision-01/`, or from the root with `pnpm --filter codemcp-film-revision-01 run <script>`.

```sh
pnpm dev                      # Remotion Studio: scrub the film and each scene
pnpm audio                    # public/audio/soundtrack.wav from the cue sheets
pnpm render:preview           # 1080p60
pnpm render:master            # 4K60 (same composition at twice the pixel density)
pnpm render:scene gate        # one scene, silent; add --4k for 2160p
pnpm still scene-gate out/gate.png --frame=600
pnpm render:cover             # docs/cover.jpg (src/cover/Cover.tsx)
pnpm render:readme-cover      # ../../../docs/images/codemcp-cover.jpg, with a play button
pnpm contact-sheet            # docs/contact-sheet.jpg from the preview
pnpm qa                       # format, constant 60 FPS, frame count, loudness, black/frozen stretches
pnpm typecheck
pnpm demo:test                # the failing test the film shows (it fails on purpose)
```

`render:preview` and `render:master` create the soundtrack if it is missing. Run `pnpm audio` after changing any cue.

## Layout

```text
src/
  timeline/     timeline.ts (bars, scene ranges, transitions), cue.ts (sound cue contract)
  design/       tokens, motion (easings, springs), camera, scene clock, fonts
  brand/        official monogram path, logo components, the thread
  ui/           window, code, cursor, keycap, tool chip, typography
  scenes/<id>/  index.tsx (picture) + cues.ts (sound), one folder per scene
  audio/        synthesiser, instruments, reverb, score, effects, mastering
  story.ts      the demo scenario shared by every scene
  Film.tsx      master composition and transitions
demo/checkout/  the small project whose bug the film fixes
scripts/        render, audio, contact sheet, QA
public/         official brand files (copied unchanged) and the rendered soundtrack
```

## Changing the film

- **Timing:** edit `src/timeline/timeline.ts`. Scenes are placed in bars (150 frames at 96 BPM); the score follows the same
  grid, so re-check `src/audio/score.ts` when a scene moves.
- **A feature announcement or another cut:** add `src/scenes/<id>/`, register it in `src/scenes/index.ts` and give it a row
  in `SCENES`. It gets its own `scene-<id>` composition automatically.
- **Other formats:** scenes are laid out on a 1920×1080 stage. A vertical or square version needs its own layout per scene;
  `--scale` only changes pixel density.
- **Copy and demo data:** `src/story.ts`. Keep it in step with `demo/checkout`.
- **Product changes:** the approval page (`src/scenes/gate/ApprovalPage.tsx`) is a rebuild of
  `extensions/codemcp/src/webview/approval/DecisionPage.tsx`; the phone follows
  `crates/gateway/src/telegram/approvals.rs`. Update them when those change.
