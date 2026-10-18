import type { RuntimeUpdateInspection } from "./runtime-update-model"

const descriptions: Record<RuntimeUpdateInspection["status"], string> = {
  available: "A newer release is available. No update has been installed.",
  "up-to-date": "The runtime is up to date.",
  ahead: "The running version is newer than the latest published release.",
  development:
    "This is a development build; automatic self-update is unavailable.",
}

export function RuntimeUpdateInspector({
  update,
}: {
  update: RuntimeUpdateInspection | null
}) {
  if (!update)
    return (
      <p className="text-xs text-muted-foreground" role="status">
        No update check has been performed for this runtime.
      </p>
    )
  return (
    <section
      aria-label="Runtime update inspection"
      className="rounded-md border p-3 text-xs"
      role="status"
    >
      <p className="font-medium">{descriptions[update.status]}</p>
      <p className="mt-1 text-muted-foreground">
        Running {update.current} · Latest {update.latest}
      </p>
    </section>
  )
}
