# QA report

Cut of 31,224 frames (8:40.4), checked on 2026-12-29.

## Files

| File | What | SHA-256 (start) |
|---|---|---|
| `out/codemcp-getting-started-1080p60.mp4` | master: music and effects, no voice | `dbb046e1569f0e43` |
| `out/codemcp-getting-started-1080p60-voice.mp4` | the same picture with English voice-over over ducked music | `1348d0cbd47733f7` |
| `out/preview.mp4` | 1080p30 preview of the master | |

## Measured

| | Master | Narrated |
|---|---|---|
| Video | H.264, yuv420p, Rec. 709, 1920 x 1080, 60 fps constant, 31,224 frames | copied from the master |
| Audio | AAC, 48 kHz stereo, 520.4 s | AAC, 48 kHz stereo, 520.4 s |
| Loudness, true peak | -16.0 LUFS, -1.7 dBTP | -16.0 LUFS, -2.5 dBTP |
| Silence over 1.5 s before the last 1.5 s | none | none |
| Voice over music while speaking | | 12 dB |

`node scripts/verify.ts` passes all checks. `pnpm check`: no errors. `tsc`, ESLint and `node demo/check.mjs` pass (nine tasks, then
Maya's three, still three after a reload). Both launch films still type-check and have no changes.

## Known results that are not clean

- `shared/qa.mts` reports **stray jumps**. It was written for films that cut only at planned places; here a page changes when the cursor
  clicks. The 32 frames it flagged in the cut before the narrated one were viewed: each is a page change, a dialog or a reload.
- **Reading time:** 13 beats have less time than 0.35 s per word plus 1 s (`pnpm check` lists them; most by under 1 s, `cf.check` by about 1 s).
- **Length:** 8:40, over the 8:00 target, after the owner's additions (tunnel token, other clients, manual reconnect).

## Review

Two rounds of three independent reviewers (first-time viewer, motion, facts) each found blockers that were fixed. Changes made after the
second round at the owner's request were checked with stills by their author and the lead, not by an independent reviewer: the light
Execute shot, the picker rows (including "or Cloudflare" on the Local LLM row), the ChatGPT entry screen, the tunnel-token steps, the manual reconnect and the narrated version.

## Not verified

- **Nobody has listened to either soundtrack.** Music, effects and voice were checked by measurement only.
- No live Claude, ChatGPT, OpenAI Platform, Cloudflare or local-LLM account or app. Those windows are redrawn from documentation and, for the
  Cloudflare tunnel pages, from the owner's screenshots. No screenshot is in the film.
- ChatGPT plans: the film states no limit, on the owner's experience. OpenAI's documentation names only Business, Enterprise and Edu for full
  MCP support.
- A manual stop and start of a temporary tunnel giving a new address is inferred from the restart behaviour.

## One incident during production

While recording for the first version, the gateway opened a real Cloudflare Quick Tunnel for under 25 seconds: it discards a stored
`trycloudflare.com` address and opens its own. Only the throw-away demo project was behind it, sign-in was required and no client
connected. The recorder now refuses such addresses.
