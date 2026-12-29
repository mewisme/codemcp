# Integration contract

## Clock

`timeline.json`. Components receive `f`, the **film frame** (0 to 4535), never a local frame. No `Math.random`, no `Date`, no CSS
animation or transition. Same `f`, same pixels.

## Layers, bottom to top

1. **Plate**: `plates/<shot>/<frame>.jpg|png`, rendered by Blender. Slabs are blank, lit, white ceramic.
2. **Surfaces**: React interface, drawn at a fixed size, projected on its slab with `matrix3d` from
   `public/tracks/<shot>.json`, blended with **multiply** (the slab's light and shadows show through the "paper"), masked by the
   matte so objects can pass in front. Therefore interface backgrounds are white or near-white; light theme only.
3. **Type**: headlines (`src/type`), flat on screen, ink on the plate.

## Surfaces

| Name | Size (px) | Component | On screen |
|---|---|---|---|
| `chat` | 760 x 1080 | `src/surfaces/Chat.tsx` | 324-1728, 1890-2088, 3132-3348 |
| `editor` | 1728 x 1080 | `src/surfaces/Editor.tsx` | 648-1728, 1890-2088, 2610-2880, 3132-3348 |
| `approval` | 1440 x 1080 | `src/surfaces/Approval.tsx` | 2088-2610 |

Each exports `({ f }: { f: number }) => JSX.Element`, root exactly the given size, `overflow: hidden`, radius 22 px, no outer
shadow. Text that carries the story is at least 24 px in surface pixels, nothing meaningful is below 20 px. The slab is often
shown at about 0.55 to 0.75 of its size at 1080p, so prefer fewer, larger lines to a faithful density.

## Shared code

`src/lib/timeline.ts` (`T` cues, `shotAt`), `src/lib/tokens.ts` (colours, fonts, easings), `src/lib/Surface.tsx` (projection).

## Audio

`public/audio/{music,sfx,mix}.wav`, 48 kHz stereo, exactly 4536/60 s, plus one stem per group in `audio/stems/`.
