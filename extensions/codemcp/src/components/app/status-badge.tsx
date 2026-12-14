import type { Badge as HostBadge } from "@/ui/presentation/blocks";
import { Badge } from "@/components/ui/badge";
import { Codicon } from "@/components/app/codicon";
import { TONE_TEXT, toneOf } from "@/components/app/tone";
import { cn } from "cn";

/** A status: always a word and an icon, tone only as a third cue. */
export function StatusBadge({ s }: { s: HostBadge | { label: string; tone: HostBadge["tone"]; icon: string } }) {
  return (
    <Badge variant="outline" className={cn("gap-1 max-w-full", TONE_TEXT[toneOf(s.tone)])}>
      <Codicon name={s.icon} />
      <span className="truncate">{s.label}</span>
    </Badge>
  );
}
