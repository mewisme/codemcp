import type { Badge as HostBadge } from "@/ui/presentation/blocks";
import { Badge } from "@/components/ui/badge";
import { TONE_TEXT, toneOf } from "@/components/app/tone";
import { cn } from "cn";

/** A status badge: its colour and text convey the state without decorative icons. */
export function StatusBadge({ s }: { s: HostBadge | { label: string; tone: HostBadge["tone"]; icon: string } }) {
  return (
    <Badge variant="outline" className={cn("cc-status-badge max-w-full min-w-0 shrink gap-1.5 self-center align-middle leading-none", TONE_TEXT[toneOf(s.tone)])} title={s.label}>
      <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current opacity-75" />
      <span className="min-w-0 truncate whitespace-nowrap">{s.label}</span>
    </Badge>
  );
}