// The `timeline` block: the recorded steps of one call, each with its title, time and state in words. The host counts and words
// every step; this file only draws them.
import type { Block } from "@/ui/presentation/blocks";
import { t } from "@/lib/i18n";
import { cn } from "cn";
import { Icon } from "@/components/app/icon";
import { TONE_TEXT, toneOf } from "@/components/app/tone";
import { Timeline, TimelineContent, TimelineDate, TimelineHeader, TimelineIndicator, TimelineItem, TimelineSeparator, TimelineTitle } from "@/components/registry/reui/timeline";

/** The recorded steps of one call, oldest first. */
export function TimelineBlock({ b }: { b: Extract<Block, { t: "timeline" }> }) {
  if (b.items.length === 0 && b.empty) {
    return (
      <section className="my-3 rounded-md border border-dashed p-4">
        <div className="font-semibold">{b.empty.title}</div>
        <p className="my-1 text-muted-foreground">{b.empty.text}</p>
      </section>
    );
  }
  return (
    <Timeline aria-label={b.label} role="list" value={b.items.length} className="my-3 ps-6 @container/timeline">
      {b.items.map((it, i) => (
        <TimelineItem key={i} step={i + 1} role="listitem" className="min-w-0">
          <TimelineHeader>
            <TimelineSeparator />
            <TimelineDate>{it.time}</TimelineDate>
            <TimelineTitle className="flex flex-wrap items-center gap-1.5 [overflow-wrap:anywhere]">
              <span>{it.title}</span>
            </TimelineTitle>
            <TimelineIndicator className={cn("flex items-center justify-center border-0 bg-background", TONE_TEXT[toneOf(it.tone)])}><Icon name={it.icon} /></TimelineIndicator>
          </TimelineHeader>
          {it.status ? <TimelineContent className={cn("text-xs", TONE_TEXT[toneOf(it.tone)])}>{it.status}</TimelineContent> : null}
        </TimelineItem>
      ))}
      <span className="sr-only">{t("web.control_center.chart_blocks.steps_recorded", { count: b.items.length })}</span>
    </Timeline>
  );
}
