// Draws the blocks the extension host sends. The host decides every word, status, permission and button; this file only
// presents them (text nodes only: nothing the host sends is ever inserted as markup).
import * as React from "react";
import type { Block, Cell, Item as HostItem } from "@/ui/presentation/blocks";
import { send } from "@/lib/bridge";
import { announce } from "@/lib/host-state";
import { t } from "@/lib/i18n";
import { cn } from "cn";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ActionGroup } from "@/components/app/action-button";
import { Codicon } from "@/components/app/codicon";
import { keyOf, press } from "@/components/app/press";
import { StatusBadge } from "@/components/app/status-badge";
import { MorphChevron } from "@/components/app/morph-chevron";
import { ToneStatus } from "@/components/app/tone-status";
import { SystemNoticeBanner } from "@/components/registry/localmode/system-notice-banner";
import { ChartBlock, TimelineBlock } from "@/webview/control-center/chart-blocks";
import { TONE_TEXT, toneOf } from "@/components/app/tone";
import { FormBlock } from "@/webview/control-center/forms/form-block";
import { SettingsGroupsBlock } from "@/webview/control-center/forms/settings-groups";
import { GridBlock } from "@/webview/control-center/tables/grid-block";
import { noticePoints } from "@/webview/control-center/notice-format";
import { SplitBlock } from "@/webview/control-center/split-block";

const folded = new Set<string>();
const toneClass = (item: Cell["tone"]): string => (toneOf(item) === "neutral" ? "" : TONE_TEXT[toneOf(item)]);

/** Status heading and supporting ideas are always visually distinct.
 * Bullets appear only for multiple ideas; the host's words stay plain text. */
function NoticeBody({ title, text: details }: { title?: string; text?: string }) {
  const points = details === undefined ? [] : noticePoints(details);
  return (
    <div className="cc-notice-copy">
      {title ? <strong className="cc-notice-title">{title}</strong> : null}
      {points.length > 1 ? (
        <ul className="cc-notice-points">{points.map((point, i) => <li key={i}>{point}</li>)}</ul>
      ) : points.length === 1 ? <p className="cc-notice-detail">{points[0]}</p> : null}
    </div>
  );
}


export function CellView({ c }: { c: Cell }) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1", toneClass(c.tone), c.strong === true && "font-semibold")}>
      {c.icon !== undefined ? <Codicon name={c.icon} /> : null}
      <span className="whitespace-nowrap">{c.text}</span>
    </span>
  );
}

/** The folded settings of a card section: closed until asked for, and the choice survives the page redrawing. */
function MoreSettings({ more }: { more: NonNullable<NonNullable<HostItem["sections"]>[number]["more"]> }) {
  const [open, setOpen] = React.useState(() => folded.has(`open:${more.summary}`));
  return (
    <Collapsible open={open} onOpenChange={(o) => { setOpen(o); folded.delete(`open:${more.summary}`); if (o) folded.add(`open:${more.summary}`); }}>
      <CollapsibleTrigger className="flex items-center gap-2 py-1 text-left text-xs font-semibold hover:underline">
        <MorphChevron open={open} /><span>{more.summary}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="grid gap-2 pt-2">
        <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
          {more.facts.map((f) => <React.Fragment key={f.k}><dt className="text-muted-foreground">{f.k}</dt><dd className="m-0 [overflow-wrap:anywhere]">{f.v}</dd></React.Fragment>)}
        </dl>
        <div className="cc-item-section-actions"><ActionGroup items={more.actions} /></div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function ItemRow({ i, actionLayout }: { i: HostItem; actionLayout?: "card" }) {
  const select = i.select;
  const cardActions = actionLayout === "card" && (i.actions?.length ?? 0) > 0;
  const progressId = React.useId();
  return (
    <Item asChild variant="outline" className={cn("@container/row items-start gap-x-4 gap-y-3 text-[length:1em]", cardActions && "cc-action-card", i.selected === true && "border-ring bg-accent")}>
      <li data-id={i.id}>
        <ItemContent className="min-w-0 basis-56 gap-0">
          <ItemTitle className="cc-item-title line-clamp-none w-full flex-wrap items-center gap-x-2 gap-y-1 text-[length:1em] leading-normal">
            {select !== undefined
              ? <button type="button" className="min-w-0 text-left font-semibold leading-5 text-[var(--vscode-textLink-foreground)] [overflow-wrap:anywhere] hover:underline" data-key={keyOf(select)} aria-current={i.selected === true ? "true" : undefined} title={i.title} onClick={() => press(select)}>{i.title}</button>
              : <span className="min-w-0 font-semibold leading-5 [overflow-wrap:anywhere]">{i.title}</span>}
            {i.status ? <StatusBadge s={i.status} /> : null}
          </ItemTitle>
          {i.subtitle ? <ItemDescription className="line-clamp-none [overflow-wrap:anywhere]">{i.subtitle}</ItemDescription> : null}
          {i.progress ? (
            <div className="my-1 grid gap-1">
              <Progress value={i.progress.value} aria-labelledby={progressId} />
              <span id={progressId} className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{i.progress.text}</span>
            </div>
          ) : null}
          {i.text ? <p className="my-1 [overflow-wrap:anywhere]">{i.text}</p> : null}
          {i.meta?.length ? <ul className="m-0 flex list-none flex-wrap gap-x-3 p-0 text-xs text-muted-foreground">{i.meta.map((m, k) => <li key={k} className="[overflow-wrap:anywhere]">{m}</li>)}</ul> : null}
        </ItemContent>
        {i.actions?.length ? <ItemActions className={cn("max-w-full flex-wrap @md/row:ms-auto", cardActions && "cc-action-card-actions")}><ActionGroup items={i.actions} /></ItemActions> : null}
        {i.sections?.map((sec) => (
          <section key={sec.title} data-slot="item-section" aria-label={sec.title} className="cc-item-section">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-semibold leading-5">{sec.title}</span>
              {sec.status ? <StatusBadge s={sec.status} /> : null}
            </div>
            {sec.text ? <p className="m-0 [overflow-wrap:anywhere]">{sec.text}</p> : null}
            {sec.meta?.length ? <ul className="m-0 flex list-none flex-wrap gap-x-3 p-0 text-xs text-muted-foreground">{sec.meta.map((m, k) => <li key={k} className="[overflow-wrap:anywhere]">{m}</li>)}</ul> : null}
            {sec.actions?.length ? <div className="cc-item-section-actions"><ActionGroup items={sec.actions} /></div> : null}
            {sec.more ? (
              <MoreSettings more={sec.more} />
            ) : null}
          </section>
        ))}
      </li>
    </Item>
  );
}

/** A short non-secret value with a Copy button. */
function CopyRow({ b }: { b: Extract<Block, { t: "copy" }> }) {
  const copy = (): void => {
    const done = (): void => announce("info", t("web.legacy.control_center.copied_label", { label: b.label }));
    const fallback = (): void => {
      const item = document.createElement("textarea");
      item.value = b.text;
      item.setAttribute("aria-hidden", "true");
      item.style.position = "fixed";
      item.style.opacity = "0";
      document.body.append(item);
      item.select();
      try { document.execCommand("copy"); done(); } catch { announce("error", t("web.legacy.control_center.could_not_copy_select_the_text")); }
      item.remove();
    };
    if (navigator.clipboard) navigator.clipboard.writeText(b.text).then(done, fallback); else fallback();
  };
  return (
    <div data-slot="copy-row" className="cc-copy-row grid gap-1.5">
      <span data-slot="copy-label" className="text-xs text-muted-foreground">{b.label}</span>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <code data-slot="copy-text" className="min-w-0 flex-1 rounded-md border bg-muted px-2 py-1 font-mono text-xs [overflow-wrap:anywhere]" aria-hidden={b.concealed === true ? "true" : undefined}>{b.text}</code>
        <Button type="button" size="sm" variant="secondary" data-key={`copy:${b.label}`} onClick={copy}><Codicon name="copy" /><span>{t("web.legacy.control_center.copy")}</span></Button>
      </div>
    </div>
  );
}

const countdownText = (until: number): string => {
  const s = Math.max(0, Math.ceil((until - Date.now()) / 1000));
  return s === 0 ? t("web.legacy.control_center.expired") : s >= 60 ? t("web.common.value_min_min_s", { value: Math.floor(s / 60), min: String(s % 60).padStart(2, "0") }) : t("web.common.value_s", { value: s });
};
function Countdown({ b }: { b: Extract<Block, { t: "countdown" }> }) {
  const [, tick] = React.useReducer((x: number) => x + 1, 0);
  React.useEffect(() => { const item = setInterval(tick, 1000); return () => clearInterval(item); }, []);
  return <p className="my-1"><span className="text-xs text-muted-foreground">{b.label}</span> <strong role="timer">{countdownText(b.expiresAtMs)}</strong></p>;
}

function SearchBox({ b }: { b: Extract<Block, { t: "search" }> }) {
  const id = React.useId();
  const timer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  return (
    <div className="my-2 grid max-w-md gap-1">
      <Label htmlFor={id}>{b.label}</Label>
      <Input id={id} type="search" data-key="search" autoComplete="off" spellCheck={false} defaultValue={b.value}
        onChange={(e) => { const v = e.currentTarget.value; if (timer.current !== undefined) clearTimeout(timer.current); timer.current = setTimeout(() => send({ type: "filter", value: v.slice(0, 64) }), 250); }} />
    </div>
  );
}

function Disclosure({ b }: { b: Extract<Block, { t: "disclosure" }> }) {
  const [open, setOpen] = React.useState(() => (b.open === true && !folded.has(`closed:${b.summary}`)) || folded.has(`open:${b.summary}`));
  return (
    <Collapsible open={open} onOpenChange={(o) => { setOpen(o); folded.delete(`open:${b.summary}`); folded.delete(`closed:${b.summary}`); folded.add(`${o ? "open" : "closed"}:${b.summary}`); }} className="cc-disclosure">
      <CollapsibleTrigger className="flex w-full items-center gap-2 px-3 py-2 text-left font-semibold hover:bg-accent/40">
        <MorphChevron open={open} /><span className="[overflow-wrap:anywhere]">{b.summary}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="px-3 pb-3"><Blocks blocks={b.blocks} /></CollapsibleContent>
    </Collapsible>
  );
}

export function BlockView({ b }: { b: Block }): React.ReactNode {
  switch (b.t) {
    case "heading": return b.level === 2 ? <h2 className="cc-section-title">{b.text}</h2> : <h3 className="cc-subsection-title">{b.text}</h3>;
    case "text": return <p className={cn("cc-copy", b.small === true && "text-xs text-muted-foreground", toneClass(b.tone))}>{b.text}</p>;
    case "banner":
      // A notice with no action is a state report (SystemNoticeBanner); a failure or something to act on keeps the full Alert.
      if (b.tone !== "error" && !b.actions?.length) {
        return <SystemNoticeBanner className="cc-alert cc-system-notice" tone={b.tone === "warn" ? "warning" : b.tone === "ok" ? "success" : "info"} icon={<Codicon name={b.icon} />}><NoticeBody title={b.title} text={b.text} /></SystemNoticeBanner>;
      }
      return (
        <Alert className="cc-alert cc-alert-with-actions" data-tone={b.tone}>
          <div className="cc-alert-message">
            <span className={cn("cc-alert-icon", toneClass(b.tone))} aria-hidden="true"><Codicon name={b.icon} /></span>
            <div className="cc-alert-copy">
              <AlertTitle className={cn("[overflow-wrap:anywhere]", toneClass(b.tone))}>{b.title}</AlertTitle>
              {b.text ? <AlertDescription className="cc-notice-description"><NoticeBody text={b.text} /></AlertDescription> : null}
            </div>
          </div>
          {b.actions?.length ? <div className="cc-alert-actions"><ActionGroup items={b.actions} /></div> : null}
        </Alert>
      );
    case "metrics":
      return (
        <div role="group" aria-label={b.label} className="cc-metric-grid">
          {b.items.map((m) => (
            <div key={m.label} className="cc-metric-card">
              <span className="cc-metric-label">
                {m.icon ? <Codicon name={m.icon} /> : null}
                <span className="[overflow-wrap:anywhere]">{m.label}</span>
              </span>
              <strong className={cn("cc-metric-value", toneClass(m.tone))}>{m.value}</strong>
            </div>
          ))}
        </div>
      );
    case "cards":
      return (
        <ul aria-label={b.label} className="cc-feature-grid">
          {b.items.map((c) => (
            <li key={c.route} className="min-w-0">
              <button type="button" data-key={`card:${c.route}`}
                onClick={() => press({ label: c.title, route: c.route })} className="cc-feature-card">
                <span className="cc-feature-head">
                  <span className="cc-feature-icon"><Codicon name={c.icon} /></span>
                  <span className="cc-feature-title">{c.title}</span>
                  <Codicon name="chevron-right" className="cc-feature-arrow" />
                </span>
                <span className="cc-feature-details">
                  <ToneStatus tone={c.tone}>{c.status}</ToneStatus>
                  {c.text ? <span className="cc-feature-description">{c.text}</span> : null}
                </span>
              </button>
            </li>
          ))}
        </ul>
      );
    case "list":
      if (b.items.length === 0 && b.empty) {
        return (
          <section className="my-3 rounded-md border border-dashed p-4">
            <div className="font-semibold">{b.empty.title}</div>
            <p className="my-1 text-muted-foreground">{b.empty.text}</p>
            {b.empty.actions?.length ? <ActionGroup items={b.empty.actions} className="mt-2" /> : null}
          </section>
        );
      }
      return <ul aria-label={b.label} className={cn("cc-list", b.layout === "tiles" && "[grid-template-columns:repeat(auto-fill,minmax(min(100%,18rem),1fr))]")}>{b.items.map((i) => <ItemRow key={i.id} i={i} actionLayout={b.actionLayout} />)}</ul>;
    case "split": return <SplitBlock b={b} render={(x) => <Blocks blocks={x} />} />;
    case "settingsGroups": return <SettingsGroupsBlock b={b} />;
    case "facts":
      return (
        <div role="region" aria-label={t("web.control_center.blocks.details")} tabIndex={0} className="cc-static-table cc-facts my-3 rounded-md border focus-visible:ring-2 focus-visible:ring-ring">
          <Table>
            <caption className="sr-only">{t("web.control_center.blocks.details")}</caption>
            <TableHeader className="sr-only"><TableRow><TableHead>{t("web.control_center.blocks.title")}</TableHead><TableHead>{t("web.control_center.blocks.value")}</TableHead></TableRow></TableHeader>
            <TableBody>{b.items.map((f, i) => (
              <TableRow key={i} className="cc-fact-pair">
                <TableHead scope="row" className="cc-fact-label">{f.k}</TableHead>
                <TableCell className="cc-fact-value">{f.v}</TableCell>
              </TableRow>
            ))}</TableBody>
          </Table>
        </div>
      );
    case "buttons": return <ActionGroup items={b.items} label={b.label} className="my-3" />;
    case "disclosure": return <Disclosure b={b} />;
    case "filters": {
      // One option of the group is always the active one (the host keeps the state), so it is a single-choice group.
      const active = b.items.find((f) => f.active);
      if (b.tabs === true) {
        const text = (f: (typeof b.items)[number]): string => `${f.label}${f.count !== undefined ? ` (${f.count})` : ""}`;
        return (
          <Tabs value={active === undefined ? "" : `${active.action}:${active.target}`} onValueChange={(v) => { const f = b.items.find((x) => `${x.action}:${x.target}` === v); if (f !== undefined) press({ label: f.label, action: f.action, target: f.target }); }} className="cc-tabs my-3">
            <TabsList variant="line" aria-label={b.label} className="group-data-horizontal/tabs:h-auto w-full flex-wrap justify-start border-b p-0">
              {b.items.map((f) => (
                <TabsTrigger key={`${f.action}:${f.target}`} value={`${f.action}:${f.target}`} data-key={`${f.action}:${f.target}`} aria-controls={undefined} className="h-auto max-w-full flex-none px-3 py-1.5 text-[length:1em] whitespace-nowrap">{text(f)}</TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        );
      }
      return (
        <ToggleGroup type="single" variant="outline" size="sm" spacing={1} aria-label={b.label} value={active === undefined ? "" : `${active.action}:${active.target}`}
          onValueChange={(v) => { const f = b.items.find((x) => `${x.action}:${x.target}` === v); if (f !== undefined) press({ label: f.label, action: f.action, target: f.target }); }} className="cc-segments">
          {b.items.map((f) => (
            <ToggleGroupItem key={`${f.action}:${f.target}`} value={`${f.action}:${f.target}`} data-key={`${f.action}:${f.target}`} className="h-8 min-h-8 max-w-full px-2.5 py-1 text-left whitespace-nowrap">
              {`${f.label}${f.count !== undefined ? ` (${f.count})` : ""}`}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      );
    }
    case "pre":
      return (
        <ScrollArea role="region" aria-label={b.label} tabIndex={0} className="my-2 max-h-96 rounded-md border bg-muted">
          <pre className="m-0 p-3 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">{b.text}</pre>
          <ScrollBar orientation="horizontal" />
        </ScrollArea>
      );
    case "steps": {
      const Tag = b.bullets === true ? "ul" : "ol";
      return <Tag aria-label={b.label} className={cn("my-2 grid gap-1 pl-5", b.bullets === true ? "list-disc" : "list-decimal")}>{b.items.map((s, k) => <li key={k} className="[overflow-wrap:anywhere]">{s}</li>)}</Tag>;
    }
    case "terms":
      return <dl className="cc-terms">{b.items.map((item) => (
        <div key={item.term} className="cc-term"><dt>{item.term}</dt><dd>{item.text}</dd></div>
      ))}</dl>;
    case "table":
      return (
        <div role="region" aria-label={b.label} tabIndex={0} className="cc-static-table my-3 rounded-md border focus-visible:ring-2 focus-visible:ring-ring">
          <Table className="w-max min-w-full table-auto">
            <caption className="sr-only">{b.label}</caption>
            <TableHeader><TableRow>{b.head.map((c) => <TableHead key={c} scope="col">{c}</TableHead>)}</TableRow></TableHeader>
            <TableBody>{b.rows.map((r, ri) => <TableRow key={ri}>{r.map((c, ci) => <TableCell key={ci} className="whitespace-nowrap">{typeof c === "string" ? c : <CellView c={c} />}</TableCell>)}</TableRow>)}</TableBody>
          </Table>
        </div>
      );
    case "grid": return <GridBlock b={b} />;
    case "chart": return <ChartBlock b={b} />;
    case "timeline": return <TimelineBlock b={b} />;
    case "form": return <FormBlock form={b.form} />;
    case "copy": return <CopyRow b={b} />;
    case "qr": return <figure className="my-3"><img className="max-w-full rounded-md bg-white p-2" src={`data:image/svg+xml;base64,${btoa(b.svg)}`} alt={b.label} width={224} height={224} /></figure>;
    case "countdown": return <Countdown b={b} />;
    case "radios":
      return (
        <fieldset className="cc-choice-fieldset">
          <legend className="cc-subsection-title">{b.label}</legend>
          {b.hint !== undefined ? <p className="cc-choice-hint">{b.hint}</p> : null}
          <RadioGroup value={b.items.find((i) => i.checked)?.id ?? ""} onValueChange={(v) => send({ type: "action", action: b.action, target: v })} className="cc-choice-list">
            {b.items.map((it) => (
              <div key={it.id} className={cn("cc-choice-option", it.checked && "cc-choice-selected")}>
                <RadioGroupItem value={it.id} id={`radio-${it.id}`} data-key={`radio:${it.id}`} aria-describedby={`radio-${it.id}-text`} className="mt-1 shrink-0" />
                <Label htmlFor={`radio-${it.id}`} className="cc-choice-label">
                  <span className="font-semibold">{it.label}</span>
                  <span id={`radio-${it.id}-text`} className="text-muted-foreground">{it.text}</span>
                </Label>
              </div>
            ))}
          </RadioGroup>
        </fieldset>
      );
    case "search": return <SearchBox b={b} />;
    case "tabs":
      // The panel of a tab is the page itself (the host navigates), so the triggers carry no aria-controls to a panel that is not here.
      return (
        <Tabs value={b.items.find((x) => x.active)?.route ?? ""} onValueChange={(route) => { const x = b.items.find((y) => y.route === route); if (x !== undefined) press({ label: x.label, route: x.route }); }} className="cc-tabs">
          <TabsList variant="line" aria-label={b.label} className="group-data-horizontal/tabs:h-auto w-full flex-wrap justify-start border-b p-0">
            {b.items.map((x) => (
              <TabsTrigger key={x.route} value={x.route} data-key={`tab:${x.route}`} aria-controls={undefined} className="h-auto max-w-full flex-none px-3 py-1.5 text-[length:1em] whitespace-nowrap">{x.label}</TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      );
  }
}

export function Blocks({ blocks }: { blocks: Block[] }) {
  return <>{blocks.map((b, i) => <BlockView key={i} b={b} />)}</>;
}