// @ts-expect-error Vitest provides jsdom, but the Desktop tsconfig omits Node/jsdom types.
import { JSDOM } from "jsdom"
import { describe, expect, it, vi } from "vitest"

import source from "../../src-tauri/src/native/slash_prompt_bridge.js?raw"

type Bridge = {
  inject: (text: string) => boolean
  configure: (names: string[]) => boolean
  take: () => string | null
  apply: (name: string, text: string) => boolean
  fail: (name: string) => boolean
}

function setup(url = "https://chatgpt.com/") {
  const dom = new JSDOM(
    '<form><textarea id="prompt-textarea"></textarea><button type="submit">Send</button></form>',
    { url, runScripts: "outside-only" }
  )
  dom.window.eval(source)
  const bridge = (
    dom.window as unknown as { __codemcpSlashPromptBridge?: Bridge }
  ).__codemcpSlashPromptBridge
  const editor = dom.window.document.querySelector(
    "#prompt-textarea"
  ) as HTMLTextAreaElement
  function type(value: string) {
    editor.value = value
    editor.dispatchEvent(new dom.window.Event("input", { bubbles: true }))
  }
  return { dom, bridge, editor, type }
}

describe("native primary slash Prompt inline autocomplete", () => {
  it("inserts selected Prompts into an existing draft without sending or requiring slash", () => {
    const { dom, bridge, editor, type } = setup()
    const submit = vi.fn()
    const input = vi.fn()
    dom.window.document
      .querySelector("form")
      ?.addEventListener("submit", submit)
    editor.addEventListener("input", input)
    type("Existing draft")
    expect(bridge?.inject("Line 1\nLine 2")).toBe(true)
    expect(editor.value).toBe("Existing draft\n\nLine 1\nLine 2")
    expect(input).toHaveBeenCalled()
    expect(editor.selectionStart).toBe(editor.value.length)
    expect(submit).not.toHaveBeenCalled()
    expect(bridge?.inject("")).toBe(false)
    expect(bridge?.inject("X".repeat(65537))).toBe(false)
    dom.window.close()
  })

  it("uses a contenteditable insertion transaction at the end of a ProseMirror-style draft", () => {
    const { dom, bridge, editor } = setup()
    const editable = dom.window.document.createElement("div")
    editable.id = "prompt-textarea"
    editable.setAttribute("contenteditable", "true")
    editable.textContent = "Existing content"
    Object.defineProperty(editable, "isContentEditable", { value: true })
    editor.replaceWith(editable)
    const execCommand = vi.fn(
      (_command: string, _ui: boolean, text: string) => {
        editable.textContent += text
        return true
      }
    )
    Object.defineProperty(dom.window.document, "execCommand", {
      value: execCommand,
      configurable: true,
    })
    expect(bridge?.inject("New Prompt")).toBe(true)
    expect(execCommand).toHaveBeenCalledWith(
      "insertText",
      false,
      "\n\nNew Prompt"
    )
    expect(editable.textContent).toBe("Existing content\n\nNew Prompt")
    dom.window.close()
  })

  it("finds a nested composer editor without editing its outer wrapper", () => {
    const { dom, bridge, editor } = setup()
    const wrapper = dom.window.document.createElement("div")
    wrapper.id = "prompt-textarea"
    const editable = dom.window.document.createElement("div")
    editable.setAttribute("contenteditable", "true")
    editable.setAttribute("role", "textbox")
    editable.textContent = "Draft"
    Object.defineProperty(editable, "isContentEditable", { value: true })
    wrapper.appendChild(editable)
    editor.replaceWith(wrapper)
    const execCommand = vi.fn(
      (_command: string, _ui: boolean, text: string) => {
        editable.textContent += text
        return true
      }
    )
    Object.defineProperty(dom.window.document, "execCommand", {
      value: execCommand,
      configurable: true,
    })
    expect(bridge?.inject("New Prompt")).toBe(true)
    expect(execCommand).toHaveBeenCalledWith(
      "insertText",
      false,
      "\n\nNew Prompt"
    )
    expect(editable.textContent).toBe("Draft\n\nNew Prompt")
    dom.window.close()
  })

  it("installs only on the primary ChatGPT origin", () => {
    const { dom, bridge } = setup("https://example.com/")
    expect(bridge).toBeUndefined()
    dom.window.close()
  })

  it("suggests prefix matches and expands into the composer without submitting", () => {
    const { dom, bridge, editor, type } = setup()
    const submit = vi.fn()
    dom.window.document
      .querySelector("form")
      ?.addEventListener("submit", submit)
    expect(bridge?.configure(["commit", "compare", "review"])).toBe(true)
    type("/c")
    const suggestion = dom.window.document.querySelector(
      '[data-codemcp-prompt="commit"]'
    ) as HTMLButtonElement
    expect(suggestion).not.toBeNull()
    expect(
      dom.window.document.querySelector('[data-codemcp-prompt="review"]')
    ).toBeNull()
    type("/commit")
    suggestion.click()
    expect(bridge?.take()).toBe("commit")
    expect(bridge?.apply("commit", "Commit the related changes")).toBe(true)
    expect(editor.value).toBe("Commit the related changes")
    expect(submit).not.toHaveBeenCalled()
    dom.window.close()
  })

  it("keeps native commands and unrelated messages untouched", () => {
    const { dom, bridge, type, editor } = setup()
    bridge?.configure(["plan", "canvas", "commit"])
    type("/plan")
    expect(
      dom.window.document.querySelectorAll("[data-codemcp-prompt]").length
    ).toBe(0)
    type("ordinary ChatGPT message")
    expect(
      dom.window.document.querySelectorAll("[data-codemcp-prompt]").length
    ).toBe(0)
    const normal = new dom.window.KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    })
    editor.dispatchEvent(normal)
    expect(normal.defaultPrevented).toBe(false)
    expect(bridge?.take()).toBeNull()
    dom.window.close()
  })

  it("does not overwrite a changed composer after an asynchronous render", () => {
    const { dom, bridge, editor, type } = setup()
    bridge?.configure(["commit"])
    type("/commit")
    const entry = dom.window.document.querySelector(
      '[data-codemcp-prompt="commit"]'
    ) as HTMLButtonElement
    entry.click()
    expect(bridge?.take()).toBe("commit")
    type("new draft")
    expect(bridge?.apply("commit", "old prompt")).toBe(false)
    expect(editor.value).toBe("new draft")
    dom.window.close()
  })

  it("rejects malformed inventories and cancels pending names on scope switch", () => {
    const { dom, bridge, type } = setup()
    expect(bridge?.configure(["commit"])).toBe(true)
    type("/commit")
    const entry = dom.window.document.querySelector(
      '[data-codemcp-prompt="commit"]'
    ) as HTMLButtonElement
    entry.click()
    expect(bridge?.configure(["review"])).toBe(true)
    expect(bridge?.take()).toBeNull()
    expect(bridge?.configure(Array(129).fill("commit"))).toBe(false)
    expect(bridge?.configure(["bad name"])).toBe(false)
    dom.window.close()
  })
})
