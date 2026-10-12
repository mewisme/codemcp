import "./surface-probe.css"

declare global {
  interface Window {
    __CODEMCP_SURFACE_PROBE__?: {
      snapshot: () => {
        value: string
        compositionEvents: number
        keyboardEvents: number
        pasteEvents: number
        dragEnterEvents: number
        dragOverEvents: number
        dropEvents: number
        droppedFiles: number
      }
    }
  }
}

const input = document.querySelector<HTMLTextAreaElement>("[data-probe-input]")!
const output = document.querySelector<HTMLOutputElement>("[data-probe-events]")!
const dropzone = document.querySelector<HTMLDivElement>(
  "[data-probe-dropzone]"
)!
const surface =
  new URLSearchParams(window.location.search).get("surface") ?? "surface"

document.documentElement.dataset.surface = surface
input.setAttribute("aria-label", surface + " input")

let compositionEvents = 0
let keyboardEvents = 0
let pasteEvents = 0
let dragEnterEvents = 0
let dragOverEvents = 0
let dropEvents = 0
let droppedFiles = 0

function render() {
  output.value = JSON.stringify({
    compositionEvents,
    keyboardEvents,
    pasteEvents,
    dragEnterEvents,
    dragOverEvents,
    dropEvents,
    droppedFiles,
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

// The drop target lives in the native child WebView rather than the Tauri
// shell. These counters must be driven by actual browser events; do not
// synthesize DataTransfer or forward drag events from React.
dropzone.addEventListener("dragenter", (event) => {
  event.preventDefault()
  if (event.isTrusted) dragEnterEvents += 1
  render()
})
dropzone.addEventListener("dragover", (event) => {
  event.preventDefault()
  if (event.isTrusted) dragOverEvents += 1
  render()
})
dropzone.addEventListener("drop", (event) => {
  event.preventDefault()
  if (event.isTrusted) {
    dropEvents += 1
    droppedFiles += event.dataTransfer?.files.length ?? 0
  }
  render()
})

window.__CODEMCP_SURFACE_PROBE__ = {
  snapshot: () => ({
    value: input.value,
    compositionEvents,
    keyboardEvents,
    pasteEvents,
    dragEnterEvents,
    dragOverEvents,
    dropEvents,
    droppedFiles,
  }),
}

render()
