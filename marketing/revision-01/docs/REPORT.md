# Production and QA report

## What was made

"Keep the keys": 75 s, nine scenes on a 30-bar, 96 BPM grid, with an original score. Story: the developer is the
copy-paste middleware → CodeMCP connects the AI to the open project → it finds a double-charge bug itself → nothing changes
until the developer allows it → fixed, tested, committed.

## Technical results (`pnpm qa`)

| Check | 1080p preview | 4K master |
|---|---|---|
| Video | H.264, 1920×1080, yuv420p, BT.709 | H.264, 3840×2160, yuv420p, BT.709 |
| Frame rate | constant 60/1, every packet 1/60 s apart | same |
| Frames, duration | 4500, 75.000 s | same |
| Audio | AAC, 48 kHz stereo | same |
| Loudness, true peak | -15.0 LUFS, -1.2 dBTP | same |

The 4K master is rendered at twice the pixel density, not upscaled. No frame interpolation. `eslint marketing` and
`pnpm typecheck` pass.

## How it was reviewed

Stills from every scene and transition boundary, a frame every 0.75 s of the whole film, a frame-to-frame difference pass
for unintended jumps (the only spikes are the intended hard cuts, the freeze and the send click), and the audio level
against the picture. **Not done:** nobody has watched it at normal speed or listened to it; motion feel, mix and pacing
need a human pass.

Fixes from review: the gap between sending the question and the editor arriving, the headline colliding with the editor
window, and a late editor fade-in.

## Accuracy

- **Demo:** the bug, failing output and passing output are from `demo/checkout`, run with Node's test runner.
- **Approval page and Telegram message:** rebuilt from the product's source and wording; they are not screen captures. For
  `edit_file` both show the requested edits as JSON, not a diff; the red and green tint is a film highlight.
- **Illustrative:** the shortened idempotency keys, the client label "ChatGPT via openai-tunnel", the phone frame, the
  compressed execution time.
- **Not shown:** peer messaging, which is only a blueprint.

## Check before publishing

1. **Unreleased features.** 0.5.0 is the latest tag. "Your model sees two" is true of the current branch; 0.5.0 code mode
   also lists the approval wait tool. The "140+ tools" count and tool wall include the unreleased subagent tools. Publish
   with the next release.
2. **Remote hosts.** The film says "Remote · SSH · Dev Container", as the README does; the README also says SSH and Dev
   Containers are not tested.
3. **OpenAI Tunnel and Cloudflare Named Tunnel** were verified against local doubles only (README, known limitations).
4. **Remotion licence** for companies with more than 3 employees, and the Codicons credit ([LICENSES.md](LICENSES.md)).

## Known visual limits

- Small interface text (tool rail, phone message, green-scene terminal) reads at full screen, not on a phone-sized player.
- No vertical or square cut.
