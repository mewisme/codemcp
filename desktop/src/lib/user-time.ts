/**
 * User-facing timestamps are formatted where they are displayed, using the
 * viewer's browser/OS locale and timezone. Keep API, persistence and HTML
 * `dateTime` values as timezone-qualified ISO instants instead.
 */
export type UserTimeVariant =
  | "date"
  | "time"
  | "timeWithSeconds"
  | "dateTime"
  | "dateTimeWithSeconds"
  | "full"
  | "relative"

export interface UserTimeOptions {
  variant?: UserTimeVariant
  /** Omit to follow the user's browser/OS locale. */
  locale?: string
  /** Omit to follow the user's browser/OS timezone, including DST. */
  timeZone?: string
  /** Displayed for missing or invalid values; invalid strings default to raw input. */
  fallback?: string
  /** Reference instant in epoch milliseconds, useful for relative-time tests. */
  now?: number
}

export function formatUserTime(
  value: string | number | Date | null | undefined,
  {
    variant = "dateTime",
    locale,
    timeZone,
    fallback = "—",
    now = Date.now(),
  }: UserTimeOptions = {}
): string {
  if (value === null || value === undefined || value === "") return fallback
  // Date-only and timezone-naive datetime strings are not instants. Never
  // silently treat them as UTC (or shift their calendar date across zones).
  if (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}(?:$|[T ])/.test(value) &&
    !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
  )
    return value
  const date = value instanceof Date ? value : new Date(value)
  const timestamp = date.getTime()
  if (!Number.isFinite(timestamp))
    return typeof value === "string" ? value : fallback

  if (variant === "relative") {
    const deltaSeconds = (timestamp - now) / 1000
    const magnitude = Math.abs(deltaSeconds)
    const [amount, unit]: [number, Intl.RelativeTimeFormatUnit] =
      magnitude < 60
        ? [Math.round(deltaSeconds), "second"]
        : magnitude < 3600
          ? [Math.round(deltaSeconds / 60), "minute"]
          : magnitude < 86400
            ? [Math.round(deltaSeconds / 3600), "hour"]
            : magnitude < 30 * 86400
              ? [Math.round(deltaSeconds / 86400), "day"]
              : magnitude < 365 * 86400
                ? [Math.round(deltaSeconds / (30 * 86400)), "month"]
                : [Math.round(deltaSeconds / (365 * 86400)), "year"]
    return new Intl.RelativeTimeFormat(locale, {
      numeric: "auto",
      style: "narrow",
    }).format(amount, unit)
  }

  const presets: Record<
    Exclude<UserTimeVariant, "relative">,
    Intl.DateTimeFormatOptions
  > = {
    date: { dateStyle: "medium" },
    time: { timeStyle: "short" },
    timeWithSeconds: { timeStyle: "medium" },
    dateTime: { dateStyle: "medium", timeStyle: "short" },
    dateTimeWithSeconds: { dateStyle: "medium", timeStyle: "medium" },
    full: { dateStyle: "full", timeStyle: "long" },
  }
  return new Intl.DateTimeFormat(locale, {
    ...presets[variant],
    ...(timeZone ? { timeZone } : {}),
  }).format(date)
}
