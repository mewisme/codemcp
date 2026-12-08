import type {
  RuntimeUpdateApplyOutcome,
  RuntimeUpdateInspection,
} from "./runtime-update-model"

const descriptions: Record<RuntimeUpdateInspection["status"], string> = {
  available: "A newer release is available. No update has been installed.",
  "up-to-date": "The runtime is up to date.",
  ahead: "The running version is newer than the latest published release.",
  development:
    "This is a development build; automatic self-update is unavailable.",
}

function ApplyOutcome({
  outcome,
  verified,
}: {
  outcome: RuntimeUpdateApplyOutcome
  verified: boolean
}) {
  if (outcome.kind === "external")
    return (
      <section
        aria-label="Runtime update handoff"
        className="mt-2 rounded-md border p-3 text-xs"
        role="status"
      >
        <p className="font-medium">
          Nothing was installed. Update this runtime outside Desktop.
        </p>
        <p className="mt-1 text-muted-foreground">{outcome.reason}</p>
        {outcome.command && (
          <p className="mt-1">
            Run <code>{outcome.command}</code> in a terminal. Desktop does not
            execute it.
          </p>
        )}
      </section>
    )
  if (outcome.kind === "unverified")
    return (
      <section
        aria-label="Runtime update result"
        className="mt-2 rounded-md border p-3 text-xs"
        role="status"
      >
        <p className="font-medium">
          The update result could not be confirmed.
        </p>
        <p className="mt-1 text-muted-foreground">
          {outcome.reason} Check the runtime version after it reconnects.
        </p>
      </section>
    )
  if (outcome.kind === "unchanged")
    return (
      <section
        aria-label="Runtime update result"
        className="mt-2 rounded-md border p-3 text-xs"
        role="status"
      >
        <p className="font-medium">No update was applied.</p>
        <p className="mt-1 text-muted-foreground">
          {outcome.notice || `Running ${outcome.current}.`}
        </p>
      </section>
    )
  return (
    <section
      aria-label="Runtime update result"
      className="mt-2 rounded-md border p-3 text-xs"
      role="status"
    >
      <p className="font-medium">
        {verified
          ? `Runtime ${outcome.target} is running.`
          : `Update to ${outcome.target} was installed; waiting for the runtime to reconnect and report that version.`}
      </p>
      {outcome.downgrade && (
        <p className="mt-1 text-muted-foreground">
          This installed an older release.
        </p>
      )}
      {outcome.notice && (
        <p className="mt-1 text-muted-foreground">{outcome.notice}</p>
      )}
    </section>
  )
}

export function RuntimeUpdateInspector({
  update,
  outcome = null,
  verified = false,
}: {
  update: RuntimeUpdateInspection | null
  outcome?: RuntimeUpdateApplyOutcome | null
  verified?: boolean
}) {
  return (
    <>
      {update ? (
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
      ) : (
        <p className="text-xs text-muted-foreground" role="status">
          No update check has been performed for this runtime.
        </p>
      )}
      {outcome && <ApplyOutcome outcome={outcome} verified={verified} />}
    </>
  )
}
