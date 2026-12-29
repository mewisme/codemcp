# Revision 02: "Once"

75.6 s, 16:9, native 60 fps, 100 BPM in 3/4 (a beat is 36 frames, a bar 108, 42 bars, 4536 frames).
`timeline.json` is the one clock: Blender, the score and the interface all read it. Every frame number below is a film frame.

## Logline

A checkout rings its bell twice for one order. An AI that could not see the code is let in, finds out why, asks before it
touches anything, and the bell rings once.

## Concepts considered

| Concept | Idea | Why it lost, or won |
|---|---|---|
| Ding | A dark miniature house; each room is a file; the AI is a light at the door | Charming, but the house explains nothing about an editor and leaves little time for the interface |
| Keep the keys, continued | Mechanical keycaps in macro | A continuation of Revision 01, and keyboards belong to every developer tool |
| Night shift | One unbroken take across a desk from 3 a.m. to sunrise | A mood without an idea; could advertise anything |
| **Once** | The monogram is two pieces, a C-shaped housing and an M-cut key; a counter bell counts the charges | **Chosen.** The metaphor exists only in this mark, one sound tells the plot, and "Allow once" is the product's real button |

## The idea

- **C is the project**: a heavy ceramic housing with an open mouth.
- **M is the way in**: a terracotta piece, cut like a key, that fits the C and only then completes the mark.
- **The bell is the truth**: it rings once per charge. The viewer hears the bug and then hears it gone.
- **The day is the story**: lamplight at night while the AI is outside; the sun rises when the piece docks; white, still noon
  while the editor waits for a decision; late gold when the bell rings once; clean paper for the mark.
- **The interface is ink on paper**: light-theme product UI printed on standing ceramic slabs, lit by the same sun as the objects.

## Look

- Palette: bone `#EFE9DD`, table `#E4DACA`, clay `#C6613F`, brass, ink `#241F1B`. No blue or purple, no glow, no particles.
- Type: Funnel Display 500 for the film's voice, tight, sentence case, large, few words. JetBrains Mono for code.
- Camera: long lenses (50 to 100 mm), slow dollies that settle, hard cuts on the bar. The camera moves to follow an action or
  to come closer to something that must be read; otherwise it holds.
- Motion: objects have weight. They accelerate, touch and stop; nothing bounces like rubber, nothing fades upward.

## Screenplay

| Bars | Frames | Shot | Picture | Words on screen | Sound |
|---|---|---|---|---|---|
| 1-3 | 0-324 | `twice` | Night, one lamp. A clay token drops on a brass counter bell. Then a second one. Two tokens lie beside it, each marked $48 | One order. / Charged twice. | Ding. Ding. Silence between |
| 4-6 | 324-648 | `outside` | The chat slab in lamplight. The question is typed, sent, answered. The clay piece stands apart in the dark | (UI) "A customer was charged twice for one order. Find out why." / "I can't see your code. Can you paste the files that handle payment?" | Keys, a lone felt piano |
| 7-10 | 648-1080 | `piece` | Sunrise. The large M slides to the C and docks. The camera flies through the C's mouth to the desk behind it | Your project / Your AI, then: CodeMCP connects your AI to the project you have open in VS Code. | Stone on stone, one deep clunk, the waltz begins |
| 11-16 | 1080-1728 | `inside` | Morning. Editor and chat side by side. Search, read, references, test; one push to the failing line | It reads your editor, unsaved changes included. | Pizzicato answers each call |
| 17-18a | 1728-1890 | `stamp` | A token is stamped with a key; the retry stamps a second token with another key | A new key on every retry. | Two stamps, two different notes |
| 18b-19 | 1890-2088 | `found` | Back at the desk: the loop is marked, the AI explains, `edit_file` waits for approval | (UI) the AI's finding | Held chord |
| 20-24 | 2088-2610 | `ask` | White noon. A token falls towards the bell and **stops in the air**. The approval page stands beside it. The cursor crosses to *Allow once* | Nothing changes until you say so. / Ask for Approval is the default mode. | The band stops dead. Room tone, one held note |
| 25-27 | 2610-2880 | `retest` | The edit lands. The test runs again and its line turns green | (UI) | Three rising steps, then a chord that waits |
| 27-29 | 2880-3132 | `once` | Late gold. The token drops and strikes | Once. | **Ding.** One. The full group enters |
| 30-31 | 3132-3348 | `commit` | Source control and chat: planned, allowed, committed, nothing pushed | (UI) | Warm, open |
| 32-34 | 3348-3672 | `any` | The same C, white light; pieces of steel, slate and clay dock in turn | ChatGPT / Claude / Any MCP client | Three docks, three chord tones |
| 35-37 | 3672-3996 | `homes` | Four housings in one row; lights come on one by one, then only one stays lit and the piece docks there | Local / WSL / SSH / Dev Containers, then: Only the workspace you choose. | Four switches, a breath, a distant dock |
| 38-42 | 3996-4536 | `lockup` | The piece docks for the last time; clay runs through the housing until object and printed mark are the same thing | Your AI, in your editor, on your say-so. / Free and open source. Install it from the VS Code Marketplace. | Cadence, the bell once, air |

## Rules of truth

`PRODUCT-TRUTH.md` decides every label, button, tool name and claim. Interface text is the product's own. The chat slab is a
generic client in our styling, not a copy of anyone's product. Time is compressed. The final mark is the official file, unchanged.
