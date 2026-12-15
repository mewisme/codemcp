// The `chart` and `timeline` blocks. Every number and every step comes from the host (counted from the calls it lists); these
// components only draw them. Each carries its words too: the chart a text summary, the timeline a title, time and state.
import * as React from "react";
import type { Block } from "@/ui/presentation/blocks";
import { t } from "@/lib/i18n";
import { cn } from "cn";
import { Codicon } from "@/components/app/codicon";
import { TONE_TEXT, toneOf } from "@/components/app/tone";
import { DistributionBar } from "@/components/registry/dashboardcn/distribution-bar";
import { EvilPieChart } from "@/components/registry/evilcharts/recharts-pie-chart";
import type { ChartConfig } from "@/components/registry/evilcharts/recharts-chart";
import { Timeline, TimelineContent, TimelineDate, TimelineHeader, TimelineIndicator, TimelineItem, TimelineSeparator, TimelineTitle } from "@/components/registry/reui/timeline";

const TONE_COLOR = { ok: "var(--success)", warn: "var(--warning)", error: "var(--destructive)", neutral: "var(--muted-foreground)" } as const;

const reducedMotion = (): boolean => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

function Donut({ b }: { b: Extract<Block, { t: "chart" }> }) {
  const data = b.items.map((it, i) => ({ id: `s${i}`, value: it.value }));
  const config: ChartConfig = Object.fromEntries(b.items.map((it, i) => [`s${i}`, { label: it.label, colors: { light: [TONE_COLOR[toneOf(it.tone)]] } }]));
  return (
    <EvilPieChart config={config} data={data} dataKey="value" nameKey="id" className="mx-auto aspect-square max-h-48 flex-none">
      <EvilPieChart.Tooltip />
      <EvilPieChart.Pie innerRadius="55%" paddingAngle={2} pieProps={{ isAnimationActive: !reducedMotion() }} />
    </EvilPieChart>
  );
}

/** A distribution of counts: a donut for outcomes, one stacked bar for shares. */
export function ChartBlock({ b }: { b: Extract<Block, { t: "chart" }> }) {
  const total = b.items.reduce((n, i) => n + i.value, 0);
  return (
    <figure role="group" aria-label={b.label} className="@container/chart cc-chart rounded-lg border bg-card">
      <figcaption className="mb-2 text-xs font-semibold text-muted-foreground">{`${b.label} (${total})`}</figcaption>
      {b.kind === "donut"
        ? (
          <div className="grid items-center gap-3 @md/chart:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
            <div aria-hidden="true"><Donut b={b} /></div>
            <ul className="m-0 grid list-none gap-1 p-0 text-sm">
              {b.items.map((it) => (
                <li key={it.label} className="flex min-w-0 items-center gap-2">
                  <span aria-hidden="true" className="size-2.5 shrink-0 rounded-[2px]" style={{ backgroundColor: TONE_COLOR[toneOf(it.tone)] }} />
                  <span className={cn("min-w-0 [overflow-wrap:anywhere]", TONE_TEXT[toneOf(it.tone)])}>{it.label}</span>
                  <span className="ml-auto font-medium tabular-nums">{it.value}</span>
                </li>
              ))}
            </ul>
          </div>
        )
        : <DistributionBar segments={b.items.map((it) => ({ name: it.label, value: it.value, color: TONE_COLOR[toneOf(it.tone)] }))} showValues valueFormatter={(v) => String(v)} />}
      <p className="sr-only">{b.summary}</p>
    </figure>
  );
}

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
            <TimelineIndicator className={cn("flex items-center justify-center border-0 bg-background", TONE_TEXT[toneOf(it.tone)])}><Codicon name={it.icon} /></TimelineIndicator>
          </TimelineHeader>
          {it.status ? <TimelineContent className={cn("text-xs", TONE_TEXT[toneOf(it.tone)])}>{it.status}</TimelineContent> : null}
        </TimelineItem>
      ))}
      <span className="sr-only">{t("web.control_center.chart_blocks.steps_recorded", { count: b.items.length })}</span>
    </Timeline>
  );
}