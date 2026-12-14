import type { Tone } from "@/ui/presentation/blocks";

const TONES: readonly string[] = ["ok", "warn", "error", "neutral"];
export const toneOf = (t: Tone | undefined): Tone => (t !== undefined && TONES.includes(t) ? t : "neutral");

/** Text colour of a status tone; meaning is always also carried by a word and an icon. */
export const TONE_TEXT: Record<Tone, string> = {
  ok: "text-success",
  warn: "text-warning",
  error: "text-destructive",
  neutral: "text-muted-foreground",
};
