import { diagnostics } from "./collector"

/** Manual, local-only export. No network transfer or automatic persistence. */
export function downloadDiagnostics(): void {
  const snapshot = diagnostics.snapshot()
  const data = new Blob([JSON.stringify(snapshot, null, 2)], {
    type: "application/json",
  })
  const url = URL.createObjectURL(data)
  const link = document.createElement("a")
  link.href = url
  link.download = "codemcp-diagnostics-" + Date.now() + ".json"
  document.body.appendChild(link)
  try {
    link.click()
  } finally {
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
  }
}
