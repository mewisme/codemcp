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
