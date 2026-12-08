export type RuntimeUpdateInspection = {
  current: string
  latest: string
  status: "available" | "up-to-date" | "ahead" | "development"
}

export function projectRuntimeUpdate(value: unknown): RuntimeUpdateInspection {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid update response")
  }
  const data = value as Record<string, unknown>
  const validVersion = (part: unknown): part is string =>
    typeof part === "string" &&
    part.length > 0 &&
    part.length <= 128 &&
    !Array.from(part).some(
      (character) =>
        character.charCodeAt(0) < 32 || character === "<" || character === ">"
    )
  if (
    !validVersion(data.current) ||
    !validVersion(data.latest) ||
    !["available", "up-to-date", "ahead", "development"].includes(
      String(data.status)
    )
  ) {
    throw new Error("Unsafe update response")
  }
  return {
    current: data.current,
    latest: data.latest,
    status: data.status as RuntimeUpdateInspection["status"],
  }
}

export type RuntimeUpdateApplyOutcome =
  | { kind: "external"; command: string; reason: string }
  | { kind: "unchanged"; current: string; target: string; notice: string }
  | { kind: "unverified"; reason: string }
  | {
      kind: "installed"
      current: string
      target: string
      downgrade: boolean
      notice: string
    }

function safeText(value: unknown, limit = 512): string {
  if (
    typeof value !== "string" ||
    value.length > limit ||
    Array.from(value).some((c) => c.charCodeAt(0) < 32 && c !== "\n")
  )
    throw new Error("Unsafe update response")
  return value
}

/** Projects Go's sanitized update.apply outcome. Anything unexpected is rejected. */
export function projectRuntimeUpdateApply(
  value: unknown
): RuntimeUpdateApplyOutcome {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid update apply response")
  const data = value as Record<string, unknown>
  if (data.external !== undefined && data.external !== null) {
    const external = data.external as Record<string, unknown>
    if (typeof external !== "object" || Array.isArray(external))
      throw new Error("Invalid update apply response")
    return {
      kind: "external",
      command: safeText(external.command),
      reason: safeText(external.reason),
    }
  }
  if (
    typeof data.changed !== "boolean" ||
    typeof data.downgrade !== "boolean"
  )
    throw new Error("Invalid update apply response")
  const base = {
    current: safeText(data.current, 128),
    target: safeText(data.target, 128),
    notice: data.notice === undefined ? "" : safeText(data.notice),
  }
  if (!data.changed) return { kind: "unchanged", ...base }
  if (!base.target) throw new Error("Invalid update apply response")
  return { kind: "installed", ...base, downgrade: data.downgrade }
}

/**
 * An acknowledged apply is not a verified update. The new version counts only
 * once a later inspection of the same target reports the installed version
 * from a different run than the one that applied it.
 */
export function updateVerified(
  outcome: RuntimeUpdateApplyOutcome | null,
  observed: { runtimeVersion: string; runId?: string } | null,
  appliedRunId: string | undefined
): boolean {
  if (outcome?.kind !== "installed" || !observed) return false
  const normalize = (version: string) => version.trim().replace(/^v/i, "")
  return (
    normalize(observed.runtimeVersion) === normalize(outcome.target) &&
    Boolean(observed.runId) &&
    observed.runId !== appliedRunId
  )
}
