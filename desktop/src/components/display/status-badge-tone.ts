export type StatusBadgeTone =
  "success" | "error" | "warn" | "info" | "debug" | "active" | "neutral"

/** Reusable semantic colors without the Badge component's shape or sizing. */
export type StatusToneColorClasses = {
  text: string
  background: string
  border: string
}

export const statusToneColorClasses = {
  success: {
    text: "text-emerald-700 dark:text-emerald-400",
    background: "bg-emerald-500/10",
    border: "border-emerald-500/30",
  },
  error: {
    text: "text-destructive",
    background: "bg-destructive/10",
    border: "border-destructive/30",
  },
  warn: {
    text: "text-amber-700 dark:text-amber-400",
    background: "bg-amber-500/10",
    border: "border-amber-500/30",
  },
  info: {
    text: "text-sky-700 dark:text-sky-400",
    background: "bg-sky-500/10",
    border: "border-sky-500/30",
  },
  debug: {
    text: "text-violet-700 dark:text-violet-400",
    background: "bg-violet-500/10",
    border: "border-violet-500/30",
  },
  active: {
    text: "text-cyan-700 dark:text-cyan-400",
    background: "bg-cyan-500/10",
    border: "border-cyan-500/30",
  },
  neutral: {
    text: "text-muted-foreground",
    background: "bg-muted/50",
    border: "border-border",
  },
} as const satisfies Record<StatusBadgeTone, StatusToneColorClasses>

/** Full colors for the actual StatusBadge component. */
export const statusToneClasses = Object.fromEntries(
  (Object.keys(statusToneColorClasses) as StatusBadgeTone[]).map((tone) => {
    const { border, background, text } = statusToneColorClasses[tone]
    return [tone, `${border} ${background} ${text}`]
  })
) as Record<StatusBadgeTone, string>
