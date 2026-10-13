import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { runInNewContext } from "node:vm"

const source = readFileSync(
  fileURLToPath(new URL("./assistant-turn-capture-or-fallback.js", import.meta.url)),
  "utf8",
)
const readOnly = readFileSync(
  fileURLToPath(new URL("./assistant-turn-dom-probe.js", import.meta.url)),
  "utf8",
)
const markdown = "# Last assistant reply\n\n**bold**\n\n| Key | Value |\n| --- | --- |\n| GFM | safe |"
const assistantSelector = '[data-conversation-role="assistant"],[data-message-author-role="assistant"]'
const actionSelector = '.turn-action-controls button[aria-label="Copy"], .turn-action-controls button[data-testid="copy-turn-action-button"]'
const actionOuter = '.turn-action-controls button[aria-label="Copy"],.turn-action-controls button[data-testid="copy-turn-action-button"]'
const turnSelector = '[data-turn-key], [data-testid^="conversation-turn-"]'
const answerSelector = '[data-markdown-text-style="assistant-message"], .markdown, article'

function fixture({
  origin = "https://chatgpt.com",
  flag = true,
  proven = true,
  matchingKey = true,
  turnCount = 2,
  latestRole = "assistant",
  buttons = 1,
  disabled = false,
  includeNestedCopy = true,
  intercept = true,
  writePermission = "denied",
  copyMode = "writeText",
  staleAfterClick = false,
  content = "Plain answer",
  copyText = markdown,
} = {}) {
  const sentinel = { text: "USER-CLIPBOARD-UNCHANGED", writes: 0 }
  const events = []
  const calls = []
  const originalWriteText = async (value) => {
    sentinel.text = value
    sentinel.writes++
  }
  const originalWrite = async (items) => originalWriteText(await (await items[0].getType("text/plain")).text())
  const writer = async (value) => calls.push(value)
  const itemWriter = async (items) => calls.push(await (await items[0].getType("text/plain")).text())
  const legacyWriter = () => false
  const clipboard = {
    writeText: intercept ? writer : originalWriteText,
    write: intercept ? itemWriter : originalWrite,
  }
  const doc = {
    execCommand: intercept ? legacyWriter : () => { sentinel.writes++; return true },
    querySelectorAll(selector) {
      assert.equal(selector, turnSelector)
      return turns
    },
  }
  let clicks = 0
  const visible = { isConnected: true, getClientRects: () => [{}] }
  const turns = []
  const labels = Array.from({ length: buttons }, (_, i) => ({
    ...visible,
    disabled,
    getAttribute(name) { return name === "aria-label" ? "Copy" : null },
    closest(selector) {
      if (selector === ".turn-action-controls") {
        return { closest: () => turns.at(-1) }
      }
      return null
    },
    click() {
      clicks++
      if (staleAfterClick) this.isConnected = false
      if (copyMode === "writeText") void clipboard.writeText(copyText)
      else if (copyMode === "write") void clipboard.write([
        { types: ["text/plain"], getType: async () => new Blob([copyText]) },
      ])
      else if (copyMode === "legacy") doc.execCommand("copy")
      else if (copyMode === "duplicate") { void clipboard.writeText(copyText); void clipboard.writeText("other") }
      else if (copyMode === "delayed") setTimeout(() => void clipboard.writeText(copyText), 270)
      else if (copyMode === "throw") throw new Error("Copy handler failed")
    },
  }))
  const turnFactory = (index, role) => ({
    ...visible,
    getAttribute(key) {
      if (key === "data-turn-key") return "turn-" + index
      if (key === "data-turn") return null
      if (key === "data-message-author-role") return null
      return null
    },
    contains: () => false,
    querySelector(selector) {
      if (selector === assistantSelector) return role === "assistant" ? {} : null
      if (selector === ".turn-action-controls") return role === "assistant" ? {} : null
      if (selector === answerSelector) return { innerText: content }
      return null
    },
    querySelectorAll(selector) {
      if (selector === actionSelector || selector === actionOuter) {
        return index === turnCount - 1 && role === "assistant" ? labels : []
      }
      throw new Error("unexpected turn selector: " + selector)
    },
  })
  for (let i = 0; i < turnCount; i++) {
    turns.push(turnFactory(i, i === turnCount - 1 ? latestRole : "assistant"))
  }
  const nestedCopy = { ...visible, getAttribute: () => "Copy" }
  const context = {
    __codemcpOfflineTurnCopyFixture: flag,
    __codemcpOfflineFinalTurnProven: proven,
    __codemcpOfflineExpectedTurnKey: matchingKey ? "turn-" + (turnCount - 1) : "wrong-turn",
    __offlineCapturedMarkdown: calls,
    __offlineCopyWriter: writer,
    __offlineCopyItems: itemWriter,
    __offlineExecCommand: legacyWriter,
    location: { origin },
    navigator: {
      clipboard,
      permissions: {
        query: async ({ name }) => {
          assert.equal(name, "clipboard-write")
          return { state: writePermission }
        },
      },
    },
    document: {
      ...doc,
      querySelectorAll(selector) {
        if (selector === turnSelector) return turns
        if (selector === 'button[aria-label="Copy"]') {
          return includeNestedCopy ? [...labels, nestedCopy] : labels
        }
        throw new Error("unexpected selector: " + selector)
      },
    },
    TextEncoder, Blob, setTimeout,
  }
  return {
    run: async () => await runInNewContext(source, context),
    observe: () => runInNewContext(readOnly, context),
    sentinel, calls, events,
    get clicked() { return clicks },
  }
}

test("only the final turn's action Copy is targeted, not nested Copy or older turns", async () => {
  const f = fixture()
  const inventory = f.observe()
  assert.equal(inventory.assistantTurnCount, 2)
  assert.equal(inventory.latestBottomCopyCount, 1)
  assert.equal(inventory.previousAssistantCopyCount, 0)
  assert.equal(inventory.nonTurnCopyCount, 1)
  assert.equal(inventory.generationProven, false)
  const output = await f.run()
  assert.equal(output.status, "captured_fixture_only")
  assert.equal(output.format, "markdown")
  assert.equal(output.text, markdown)
  assert.equal(f.clicked, 1)
  assert.deepEqual(f.calls, [markdown])
  assert.equal(f.sentinel.writes, 0)
})

for (const copyMode of ["writeText", "write"]) {
  test("captures original Markdown with " + copyMode + " without a native clipboard write", async () => {
    const f = fixture({ copyMode, turnCount: 1 })
    const r = await f.run()
    assert.equal(r.format, "markdown")
    assert.equal(r.text, markdown)
    assert.equal(f.sentinel.text, "USER-CLIPBOARD-UNCHANGED")
  })
}

for (const [options, reason] of [
  [{ proven: false }, "final_turn_not_proven"],
  [{ matchingKey: false }, "latest_assistant_turn_not_bound"],
  [{ latestRole: "user" }, "latest_assistant_turn_not_bound"],
  [{ turnCount: 0 }, "latest_assistant_turn_not_bound"],
  [{ buttons: 0 }, "ambiguous_or_disabled_turn_copy"],
  [{ buttons: 2 }, "ambiguous_or_disabled_turn_copy"],
  [{ disabled: true }, "ambiguous_or_disabled_turn_copy"],
  [{ intercept: false }, "interceptor_not_ready"],
  [{ writePermission: "granted" }, "native_write_not_denied"],
]) {
  test("fail-closed, no click: " + reason + " " + JSON.stringify(options), async () => {
    const f = fixture(options)
    const r = await f.run()
    assert.equal(r.format, "plaintext")
    assert.equal(r.reason, reason)
    assert.equal(f.clicked, 0)
    assert.equal(f.sentinel.writes, 0)
  })
}

test("invalid origin and fixture flag never click or touch clipboard", async () => {
  for (const options of [{ flag: false }, { origin: "https://evil.example" }]) {
    const f = fixture(options)
    assert.equal((await f.run()).status, "disabled")
    assert.equal(f.clicked, 0)
    assert.equal(f.sentinel.writes, 0)
  }
})

for (const [copyMode, reason] of [
  ["legacy", "copy_capture_missing_or_invalid"],
  ["duplicate", "copy_capture_missing_or_invalid"],
  ["throw", "copy_handler_failed"],
]) {
  test(copyMode + " does not produce a misleading Markdown result", async () => {
    const f = fixture({ copyMode })
    const r = await f.run()
    assert.equal(r.format, "plaintext")
    assert.equal(r.reason, reason)
    assert.equal(f.sentinel.writes, 0)
  })
}

test("result stale after clicking is not accepted as Markdown", async () => {
  const f = fixture({ staleAfterClick: true })
  const r = await f.run()
  assert.equal(r.format, "plaintext")
  assert.equal(r.reason, "turn_changed_after_click")
})

test("oversized Copy payload falls back to original verified plain text", async () => {
  const f = fixture({ copyText: "a".repeat(256 * 1024 + 10) })
  const r = await f.run()
  assert.equal(r.format, "plaintext")
  assert.equal(r.text, "Plain answer")
  assert.equal(f.sentinel.writes, 0)
})

test("deferred Copy after capture timeout never reaches native clipboard", async () => {
  const f = fixture({ copyMode: "delayed" })
  const r = await f.run()
  assert.equal(r.format, "plaintext")
  assert.equal(r.reason, "copy_capture_missing_or_invalid")
  // The document-start interception remains installed after fallback.
  await new Promise((resolve) => setTimeout(resolve, 320))
  assert.equal(f.clicked, 1)
  assert.deepEqual(f.calls, [markdown])
  assert.equal(f.sentinel.writes, 0)
  assert.equal(f.sentinel.text, "USER-CLIPBOARD-UNCHANGED")
})
