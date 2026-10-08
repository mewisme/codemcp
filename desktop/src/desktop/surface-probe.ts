import "./surface-probe.css"

declare global {
  interface Window {
    __CODEMCP_SURFACE_PROBE__?: {
      snapshot: () => {
        value: string
        compositionEvents: number
        keyboardEvents: number
        pasteEvents: number
      }
    }
  }
}

const input = document.querySelector<HTMLTextAreaElement>("[data-probe-input]")!
const output = document.querySelector<HTMLOutputElement>("[data-probe-events]")!
const surface =
  new URLSearchParams(window.location.search).get("surface") ?? "surface"

document.documentElement.dataset.surface = surface
input.setAttribute("aria-label", surface + " input")

let compositionEvents = 0
let keyboardEvents = 0
let pasteEvents = 0

function render() {
  output.value = JSON.stringify({
    compositionEvents,
    keyboardEvents,
    pasteEvents,
    surface,
    valueLength: input.value.length,
  })
}

input.addEventListener("keydown", () => {
  keyboardEvents += 1
  render()
})
input.addEventListener("compositionstart", () => {
  compositionEvents += 1
  render()
})
input.addEventListener("compositionupdate", () => {
  compositionEvents += 1
  render()
})
input.addEventListener("compositionend", () => {
  compositionEvents += 1
  render()
})
input.addEventListener("paste", () => {
  pasteEvents += 1
  render()
})

window.__CODEMCP_SURFACE_PROBE__ = {
  snapshot: () => ({
    value: input.value,
    compositionEvents,
    keyboardEvents,
    pasteEvents,
  }),
}

render()
