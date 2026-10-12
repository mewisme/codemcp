import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"

const script = readFileSync(
  new URL("./command_shortcut_guard.js", import.meta.url),
  "utf8"
)

function bootstrap(origin = "https://chatgpt.com") {
  const listeners = []
  const window = {
    addEventListener(type, listener, capture) {
      listeners.push({ type, listener, capture })
    },
  }
  const context = { window, location: { origin } }
  runInNewContext(script, context)
  return { window, listeners, context }
}

function press(listener, options = {}) {
  const calls = []
  listener({
    isTrusted: true,
    key: "k",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    preventDefault: () => calls.push("preventDefault"),
    stopImmediatePropagation: () => calls.push("stopImmediatePropagation"),
    ...options,
  })
  return calls
}

test("blocks trusted Ctrl/Cmd+K before the embedded site's handlers", () => {
  const { listeners, context } = bootstrap()
  assert.equal(listeners.length, 1)
  assert.equal(listeners[0].type, "keydown")
  assert.equal(listeners[0].capture, true)
  for (const modifiers of [{ ctrlKey: true }, { metaKey: true }]) {
    assert.deepEqual(press(listeners[0].listener, modifiers), [
      "preventDefault",
      "stopImmediatePropagation",
    ])
  }
  // Re-execution during navigation must not duplicate handlers.
  runInNewContext(script, context)
  assert.equal(listeners.length, 1)
})

test("leaves typing, other shortcuts, and synthetic keys alone", () => {
  const { listeners } = bootstrap()
  const listener = listeners[0].listener
  for (const modifiers of [
    {},
    { key: "h", ctrlKey: true },
    { shiftKey: true, ctrlKey: true },
    { altKey: true, metaKey: true },
    { ctrlKey: true, isComposing: true },
    { ctrlKey: true, isTrusted: false },
  ]) {
    assert.deepEqual(press(listener, modifiers), [])
  }
})

test("never installs the shortcut interception on a non-ChatGPT origin", () => {
  assert.equal(bootstrap("https://example.com").listeners.length, 0)
})
