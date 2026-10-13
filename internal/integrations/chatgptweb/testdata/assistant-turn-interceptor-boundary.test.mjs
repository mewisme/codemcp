import assert from "node:assert/strict"
import { test } from "node:test"

// Synthetic native-write counter only. The operating-system clipboard is
// never accessed. These negative controls document why patching JS methods
// immediately before a click is not a complete security boundary.

function clipboardFixture() {
  const state = { value: "USER-CLIPBOARD-SENTINEL", writes: 0, calls: [] }
  const nativeWriteText = async (text) => {
    state.writes++
    state.value = text
  }
  const clipboard = { writeText: nativeWriteText }
  return { state, clipboard, nativeWriteText }
}

test("late interceptor does not prevent an existing bound Clipboard API method", async () => {
  const { state, clipboard } = clipboardFixture()
  const cachedWriter = clipboard.writeText.bind(clipboard)
  clipboard.writeText = async (text) => state.calls.push(text)
  await cachedWriter("# Markdown leaked via cached native method")
  assert.equal(state.writes, 1)
  assert.equal(state.calls.length, 0)
  // This failure demonstrates why live Copy is forbidden until isolation.
})

test("restoring a temporary interceptor allows delayed native clipboard writes", async () => {
  const { state, clipboard, nativeWriteText } = clipboardFixture()
  clipboard.writeText = async (text) => state.calls.push(text)
  const delayed = new Promise((resolve) => setTimeout(
    () => { void clipboard.writeText("late Markdown").then(resolve) }, 25,
  ))
  clipboard.writeText = nativeWriteText
  await delayed
  assert.equal(state.writes, 1)
  assert.equal(state.value, "late Markdown")
  assert.deepEqual(state.calls, [])
})

test("document-start interceptor retained throughout the tab lifetime captures cached and delayed writes", async () => {
  const { state, clipboard } = clipboardFixture()
  clipboard.writeText = async (text) => state.calls.push(text)
  const cachedWriter = clipboard.writeText.bind(clipboard)
  const delayed = new Promise((resolve) => setTimeout(
    () => { void cachedWriter("# safe Markdown").then(resolve) }, 25,
  ))
  await delayed
  assert.equal(state.writes, 0)
  assert.deepEqual(state.calls, ["# safe Markdown"])
})

test("no interceptor readiness means final turn is never clicked", async () => {
  const { state, clipboard } = clipboardFixture()
  const guardReady = false
  let clicks = 0
  const copy = () => { clicks++; void clipboard.writeText("# Copy") }
  if (guardReady) copy()
  assert.equal(clicks, 0)
  assert.equal(state.writes, 0)
})
