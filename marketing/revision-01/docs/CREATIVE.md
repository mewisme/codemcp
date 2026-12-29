# CodeMCP launch film — "Keep the keys"

The storyboard below is the production brief. Where the finished film differs in detail (timing of individual beats,
choreography), the scene source is authoritative.

75 s · 16:9 · 60 fps · 96 BPM (one bar = 150 frames, 30 bars)

## Product truth the film rests on

CodeMCP is a VS Code extension with a Rust MCP gateway. It connects an AI client (ChatGPT, Claude, any MCP client) to the
project open in VS Code, so it can read, search, diagnose, edit, test and use Git **through the editor**, and every write,
command, network and control action **waits for approval** by default. That second half is the difference.

## Three directions considered

| Direction | Idea | Strength | Weakness |
|---|---|---|---|
| A. "The middleware" | Open on the developer as a human clipboard between chat and editor | Recognised in one second | Comedy alone does not sell control |
| B. "The gate" | The whole film from inside one approval: everything stops until you say yes | Unique, emotional climax | Slow to explain what the product is |
| C. "One line" | The monogram is one closed stroke; that stroke is the wire every call travels | A visual system, a memorable ending | Abstract on its own |

**Selected:** A's hook, C's line as the spine of every scene, B's gate as the climax.

## Message

- **Line to remember:** *Let AI in. Keep the keys.*
- **Problem:** you are the copy-paste middleware between a smart model and your code.
- **Answer:** connect the model to the workspace; it investigates on its own; nothing changes until you allow it.

## Identity of the film

- **Palette:** the product's warm neutrals (`tokens.css`) and the clay accent `#d97757`. Dark world for work; the world turns
  **cream** at the single moment of human decision.
- **Type:** Manrope (the face the wordmark was drawn from), JetBrains Mono for code.
- **The thread:** a terracotta line with a bright head. It is the connection, the request, the stop at the gate, and at the
  end it draws the monogram.
- **Motion:** heavy symmetric camera (`ease.swift`), long-settling entrances (`ease.settle`), springs only for things a hand
  touches. Quiet holds after every reveal.

## Screenplay and storyboard

Frames are local to each scene at 60 fps. A beat is 37.5 frames.

### 1 · Middleware — bars 1–3 (0:00–0:07.5, 450 f) — *the hook*
A chat window left, an editor right, both dim. A giant **⌘/Ctrl + C** keycap slams into frame (f 0–20); the selected code
lifts off the editor and flies to the chat. **Ctrl + V** slams. An error flies back the other way. The loop repeats, faster
each time (periods 75 → 40 → 20 → 10 f) until the screen is a storm of flying snippets. Type: **"Copy." "Paste." "Explain."
"Repeat."**, one word per hit. At f 300 everything freezes and drains away in silence. Centre: **"You are the middleware."**
(f 315–420). It collapses into one clay dot at (960, 540) on the last frame.

### 2 · One line — bars 4–6 (7.5–15 s, 450 f) — *the reveal*
From the dot (f 0) the thread shoots left to a chat composer labelled "Your AI" and right to an editor titled
"checkout — Visual Studio Code". A pulse runs along it in both directions. **"Connect your AI to the project you have open."**
Client names appear under the composer: ChatGPT · Claude · any MCP client. Then both ends retract into the centre and the
thread becomes the monogram, drawn in one stroke (the product is named by its mark); the wordmark lands. Camera pushes
through the mark into scene 3 (f 420–450).

### 3 · Ask — bars 7–8 (15–20 s, 300 f)
Macro on the composer of an AI chat (generic client, our styling). The question types:
**"Customers are being charged twice. Find out why."** Send button press (f ~170). The message condenses into the thread's
head, which leaves to the right; the camera follows it (push-left into scene 4). No headline: the question is the headline.

### 4 · Investigate — bars 9–13 (20–32.5 s, 750 f) — *it finds the bug itself*
Inside VS Code, shot in 3D. A call rail on the left fills as tools run, each a `ToolChip` fed by the thread:
`search_text "idempotencyKey"` → matches light across a fan of file planes in depth; `read_file src/payments/charge.ts` —
the chosen plane flies to the front (caption: **"Unsaved edits included."**); `find_references chargeOrder`;
`get_diagnostics`; `test_run` → terminal rises: `✖ charges once when the gateway times out` / `expected 1 charge, got 2`.
(test_run is an execute call: show a small "allowed" shield on it.) Camera dives to line 6, `randomUUID()` inside the loop
ignites; annotation: **"A new key on every retry."** Headline early in the scene: **"It reads the code. Not your clipboard."**

### 5 · Two tools — bars 14–16 (32.5–40 s, 450 f) — *the quiet breath*
Camera pulls far back: hundreds of tool names (real names from prompts/tools) float as a wall in depth. They rush inward and
collapse into two large tiles: **search** and **execute**. **"140+ tools. Your model sees two."** Then a tiny Python cell
inside `execute` calling two tools proves it (quiet, small). Hold.

### 6 · The gate — bars 17–21 (40–52.5 s, 750 f) — *climax*
The model sends `edit_file`. The thread races right and **stops dead** at a vertical gate (f 40). Music cuts to silence.
The world floods cream from the stop point. **"Nothing changes until you say so."** The approval page ("Review file
change", the exact edits as requested, *Deny* focused, *Allow for this session*, *Allow once*, "No changes applied", a ticking expiry).
Permission modes as a small row: Read Only · **Ask for Approval** · Auto Execute · Trusted Workspace · Full Control.
Then you are not at your desk: a phone rises; Telegram bot message "🛡 Approval needed", `edit_file · write · via …`,
buttons **✅ Allow once / 🔁 Allow for session / 🚫 Deny** (opt-in; caption: **"Or from your phone."**). The thumb taps Allow
once (f ~560, the downbeat of bar 21 = local 600 is the impact: tap at 590). The gate opens, the thread surges through, the
world floods back to dark.

### 7 · Green — bars 22–24 (52.5–60 s, 450 f) — *resolution*
The diff lands in the file (one line leaves the loop, one arrives above it). Test re-runs: `✔ charges once when the gateway
times out`, `pass 1`. `git_commit_plan` shows the planned commit `fix(payments): reuse one idempotency key per order`;
`git_commit_apply` — allowed — the commit seals into a history line. **"Fixed. Tested. Committed."** then
**"You approved every change."**

### 8 · Anywhere — bars 25–26 (60–65 s, 300 f) — *breadth, on the beat*
Four hard beat-cuts (75 f each), each one bold line plus a small diagram on the thread:
**Local · WSL · Remote** — **OpenAI Tunnel · Cloudflare · OAuth** — **Browser · Memory · Skills** —
**One workspace at a time.**

### 9 · Keep the keys — bars 27–30 (65–75 s, 600 f) — *the signature*
Everything collapses into a point. The thread draws the monogram once, slowly, with the three-note signature. The official
wordmark replaces it. **"Let AI in. Keep the keys."** Then: **Free and open source · VS Marketplace & Open VSX**. Hold to the
end, fading only the music's tail.

## Accuracy rules

- Show only what exists in the repository: no peer messaging (blueprint only), no invented UI.
- Approval wording is the extension's own (`l10n/en.json`, `crates/gateway/locales/en.toml`).
- Telegram is opt-in. Approvals are policy, not a sandbox: never claim a sandbox.
- No third-party logos. "ChatGPT", "Claude", "Visual Studio Code" appear as plain text.
- Execution time is compressed for the film.
