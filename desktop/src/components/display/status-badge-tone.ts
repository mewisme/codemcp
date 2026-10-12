export type StatusBadgeTone =
  "success" | "error" | "warn" | "info" | "debug" | "active" | "neutral"

export const statusToneClasses: Record<StatusBadgeTone, string> = {
  success:
    "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  error: "border-destructive/30 bg-destructive/10 text-destructive",
  warn: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400",
  info: "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-400",
  debug:
    "border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-400",
  active: "border-cyan-500/30 bg-cyan-500/10 text-cyan-700 dark:text-cyan-400",
  neutral: "border-border bg-muted/50 text-muted-foreground",
}
