# Production and QA report: "Once"

## Result

| | 1080p preview | 4K master |
|---|---|---|
| File | `out/codemcp-once-1080p60.mp4` | `out/codemcp-once-4k60.mp4` |
| Format | H.264, yuv420p, Rec. 709, 1920 x 1080 | H.264, yuv420p, Rec. 709, 3840 x 2160 |
| Frames | 4536, constant 60 fps, 75.6 s | 4536, constant 60 fps, 75.6 s |
| Audio | AAC 320 kbit/s, 48 kHz stereo, -16.8 LUFS, -1.3 dBTP | same mix |

`pnpm qa` checks format, constant frame spacing, frame count, loudness, true peak and one-frame jumps away from the planned cuts.

## What Revision 01 lacked, and the answer

| Revision 01 | Revision 02 |
|---|---|
| Glowing line on dark gradients, visible banding | Physical world with real light; dither over the finished picture, PNG frames |
| Synthesised music and many whooshes that fought it | Recorded instruments, tuned object sounds, no whoosh, a story told by one bell |
| A list of features cut to the beat | One bug from report to commit |
| "Requested by ChatGPT", a localhost browser, "140+ tools" shown as facts of the product | Checked against the source again; see `PRODUCT-TRUTH.md` |

## Reviews

Two reviewers who had not made the film saw the first cut, one as a first-time viewer and director, one as technical auditor;
the first saw the third cut again. What changed because of them:

- The green test line is now held close before the bell rings; it used to be out of frame.
- The film sentence over the editor shot, two framings there instead of five.
- "Codex" and the wooden piece removed: the product documents ChatGPT and Claude.
- The decision buttons stay in frame; the headline leaves before the page arrives and says which mode is the default.
- No approval grants itself on screen.
- White noon, gold bell and dark row instead of 45 seconds of one beige.
- The stopped token is the one that later falls. The clay piece waits beside its housing instead of popping in.
- Motion blur and defocus of the interface match the slab it is printed on.
- A two-frame smear at a hidden camera jump: the jump is now a real cut.
- The quiet part is 6 dB louder, the return 12 dB instead of 19.

## Known limits

- **Nobody has judged the sound by ear.** It was composed and balanced from measurements and spectrograms.
  `AUDIO.md` lists what to listen for.
- The interface is redrawn for the camera: larger text, fewer rows, open fonts instead of the machine's. The approval page was
  compared with a render of the product's own page. Deviations: rows that repeat other content are left out.
- The inline diff is Git's working tree view, opened by the developer; CodeMCP does not open it.
- `test_run` shows its terminal from the start, which corresponds to `codemcp.terminal.reveal: always`; by default it appears when a run
  fails.
- The approvals of the two test runs and of the commit are shown as already given ("Allowed once"); only the edit is shown in full.
- Time is compressed. SSH and Dev Containers are supported by the product but not part of its automated tests.
- The 4K plates of `homes` and `inside` were rendered again with a larger shadow memory after Blender reported it full; the final
  plates of both report no such error, and the master was compared with the preview over all 4536 frames.
- Plates are 8-bit JPEG at quality 97, rendered with EEVEE (ray-traced reflections and shadows), 32 samples.
