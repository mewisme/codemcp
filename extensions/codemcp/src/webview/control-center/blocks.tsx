// Draws the blocks the extension host sends. The host decides every word, status, permission and button; this file only
// presents them (text nodes only: nothing the host sends is ever inserted as markup).
import * as React from "react";
import type { Block, Cell, Item as HostItem } from "@/ui/presentation/blocks";
import { send } from "@/lib/bridge";
import { announce } from "@/lib/host-state";
import { tr } from "@/lib/i18n";
import { cn } from "cn";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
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
import { SplitBlock } from "@/webview/control-center/split-block";

const folded = new Set<string>();
const toneClass = (t: Cell["tone"]): string => (toneOf(t) === "neutral" ? "" : TONE_TEXT[toneOf(t)]);

export function CellView({ c }: { c: Cell }) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1", toneClass(c.tone), c.strong === true && "font-semibold")}>
      {c.icon !== undefined ? <Codicon name={c.icon} /> : null}
      <span className="[overflow-wrap:anywhere]">{c.text}</span>
    </span>
  );
}

function ItemRow({ i }: { i: HostItem }) {
  const select = i.select;
  const progressId = React.useId();
  return (
    <Item asChild variant="outline" className={cn("@container/row items-start gap-x-3 gap-y-2 p-3 text-[length:1em]", i.selected === true && "border-ring bg-accent")}>
      <li data-id={i.id}>
        <ItemContent className="min-w-0 basis-56 gap-0">
          <ItemTitle className="line-clamp-none w-full flex-wrap text-[length:1em] leading-normal">
            {select !== undefined
              ? <button type="button" className="text-left font-semibold text-[var(--vscode-textLink-foreground)] [overflow-wrap:anywhere] hover:underline" data-key={keyOf(select)} aria-current={i.selected === true ? "true" : undefined} title={i.title} onClick={() => press(select)}>{i.title}</button>
              : <span className="font-semibold [overflow-wrap:anywhere]">{i.title}</span>}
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
        {i.actions?.length ? <ItemActions className="max-w-full flex-wrap @md/row:ms-auto"><ActionGroup items={i.actions} /></ItemActions> : null}
      </li>
    </Item>
  );
}

/** A short non-secret value with a Copy button. */
function CopyRow({ b }: { b: Extract<Block, { t: "copy" }> }) {
  const copy = (): void => {
    const done = (): void => announce("info", tr("Copied: {0}", b.label));
    const fallback = (): void => {
      const t = document.createElement("textarea");
      t.value = b.text;
      t.setAttribute("aria-hidden", "true");
      t.style.position = "fixed";
      t.style.opacity = "0";
      document.body.append(t);
      t.select();
      try { document.execCommand("copy"); done(); } catch { announce("error", tr("Could not copy. Select the text and copy it yourself.")); }
      t.remove();
    };
    if (navigator.clipboard) navigator.clipboard.writeText(b.text).then(done, fallback); else fallback();
  };
  return (
    <div data-slot="copy-row" className="my-2 grid gap-1">
      <span data-slot="copy-label" className="text-xs text-muted-foreground">{b.label}</span>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <code data-slot="copy-text" className="min-w-0 flex-1 rounded-md border bg-muted px-2 py-1 font-mono text-xs [overflow-wrap:anywhere]" aria-hidden={b.concealed === true ? "true" : undefined}>{b.text}</code>
        <Button type="button" size="sm" variant="secondary" data-key={`copy:${b.label}`} onClick={copy}><Codicon name="copy" /><span>{tr("Copy")}</span></Button>
      </div>
    </div>
  );
}

const countdownText = (until: number): string => {
  const s = Math.max(0, Math.ceil((until - Date.now()) / 1000));
  return s === 0 ? tr("Expired") : s >= 60 ? tr("{0} min {1} s", Math.floor(s / 60), String(s % 60).padStart(2, "0")) : tr("{0} s", s);
};
function Countdown({ b }: { b: Extract<Block, { t: "countdown" }> }) {
  const [, tick] = React.useReducer((x: number) => x + 1, 0);
  React.useEffect(() => { const t = setInterval(tick, 1000); return () => clearInterval(t); }, []);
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
    <Collapsible open={open} onOpenChange={(o) => { setOpen(o); folded.delete(`open:${b.summary}`); folded.delete(`closed:${b.summary}`); folded.add(`${o ? "open" : "closed"}:${b.summary}`); }} className="my-2 rounded-md border">
      <CollapsibleTrigger className="flex w-full items-center gap-2 px-3 py-2 text-left font-semibold">
        <MorphChevron open={open} /><span className="[overflow-wrap:anywhere]">{b.summary}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="px-3 pb-3"><Blocks blocks={b.blocks} /></CollapsibleContent>
    </Collapsible>
  );
}

export function BlockView({ b }: { b: Block }): React.ReactNode {
  switch (b.t) {
    case "heading": return b.level === 2 ? <h2 className="mt-5 mb-2 text-base font-semibold">{b.text}</h2> : <h3 className="mt-4 mb-1.5 font-semibold [overflow-wrap:anywhere]">{b.text}</h3>;
    case "text": return <p className={cn("my-1.5 [overflow-wrap:anywhere]", b.small === true && "text-xs text-muted-foreground", toneClass(b.tone))}>{b.text}</p>;
    case "banner":
      // A notice with no action is a state report (SystemNoticeBanner); a failure or something to act on keeps the full Alert.
      if (b.tone !== "error" && !b.actions?.length) {
        return <SystemNoticeBanner className="my-3" tone={b.tone === "warn" ? "warning" : b.tone === "ok" ? "success" : "info"} icon={<Codicon name={b.icon} />}><strong className="font-semibold">{b.title}</strong>{b.text ? <span>{` ${b.text}`}</span> : null}</SystemNoticeBanner>;
      }
      return (
        <Alert className="my-3">
          <Codicon name={b.icon} className={toneClass(b.tone)} />
          <AlertTitle className={cn("[overflow-wrap:anywhere]", toneClass(b.tone))}>{b.title}</AlertTitle>
          {b.text ? <AlertDescription className="[overflow-wrap:anywhere]">{b.text}</AlertDescription> : null}
          {b.actions?.length ? <div className="col-span-full mt-2"><ActionGroup items={b.actions} /></div> : null}
        </Alert>
      );
    case "metrics":
      return (
        <div role="group" aria-label={b.label} className="my-3 grid gap-2 [grid-template-columns:repeat(auto-fit,minmax(min(100%,9rem),1fr))]">
          {b.items.map((m) => (
            <Card key={m.label} className="gap-1 p-3">
              <span className="flex items-center gap-1 text-xs text-muted-foreground">{m.icon ? <Codicon name={m.icon} /> : null}<span className="[overflow-wrap:anywhere]">{m.label}</span></span>
              <strong className={cn("text-lg [overflow-wrap:anywhere]", toneClass(m.tone))}>{m.value}</strong>
            </Card>
          ))}
        </div>
      );
    case "cards":
      return (
        <ul aria-label={b.label} className="m-0 my-3 grid list-none gap-2 p-0 [grid-template-columns:repeat(auto-fill,minmax(min(100%,13rem),1fr))]">
          {b.items.map((c) => (
            <li key={c.route}>
              <button type="button" data-key={`card:${c.route}`} onClick={() => press({ label: c.title, route: c.route })} className="flex h-full w-full flex-col items-start gap-1 rounded-md border bg-card p-3 text-left hover:bg-accent">
                <span className="flex items-center gap-2 font-semibold"><Codicon name={c.icon} /><span className="[overflow-wrap:anywhere]">{c.title}</span></span>
                <ToneStatus tone={c.tone}>{c.status}</ToneStatus>
                {c.text ? <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{c.text}</span> : null}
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
      return <ul aria-label={b.label} className={cn("m-0 my-3 grid list-none gap-2 p-0", b.layout === "tiles" && "[grid-template-columns:repeat(auto-fill,minmax(min(100%,18rem),1fr))]")}>{b.items.map((i) => <ItemRow key={i.id} i={i} />)}</ul>;
    case "split": return <SplitBlock b={b} render={(x) => <Blocks blocks={x} />} />;
    case "settingsGroups": return <SettingsGroupsBlock b={b} />;
    case "facts": return <dl className="my-3 grid grid-cols-1 gap-x-4 gap-y-1 @md:[grid-template-columns:minmax(0,max-content)_minmax(0,1fr)]">{b.items.flatMap((f) => [<dt key={`k${f.k}`} className="text-muted-foreground">{f.k}</dt>, <dd key={`v${f.k}`} className="m-0 [overflow-wrap:anywhere]">{f.v}</dd>])}</dl>;
    case "buttons": return <ActionGroup items={b.items} label={b.label} className="my-3" />;
    case "disclosure": return <Disclosure b={b} />;
    case "filters": {
      // One option of the group is always the active one (the host keeps the state), so it is a single-choice group.
      const active = b.items.find((f) => f.active);
      return (
        <ToggleGroup type="single" variant="outline" size="sm" spacing={1} aria-label={b.label} value={active === undefined ? "" : `${active.action}:${active.target}`}
          onValueChange={(v) => { const f = b.items.find((x) => `${x.action}:${x.target}` === v); if (f !== undefined) press({ label: f.label, action: f.action, target: f.target }); }} className="my-2 w-full flex-wrap">
          {b.items.map((f) => (
            <ToggleGroupItem key={`${f.action}:${f.target}`} value={`${f.action}:${f.target}`} data-key={`${f.action}:${f.target}`} className="h-auto min-h-6 max-w-full py-1 text-left whitespace-normal [overflow-wrap:anywhere]">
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
    case "terms": return <dl className="my-2 grid gap-1">{b.items.flatMap((t) => [<dt key={`k${t.term}`} className="font-semibold">{t.term}</dt>, <dd key={`v${t.term}`} className="m-0 mb-1 text-muted-foreground [overflow-wrap:anywhere]">{t.text}</dd>])}</dl>;
    case "table":
      return (
        <ScrollArea role="region" aria-label={b.label} tabIndex={0} className="my-3 rounded-md border">
          <Table>
            <caption className="sr-only">{b.label}</caption>
            <TableHeader><TableRow>{b.head.map((c) => <TableHead key={c} scope="col">{c}</TableHead>)}</TableRow></TableHeader>
            <TableBody>{b.rows.map((r, ri) => <TableRow key={ri}>{r.map((c, ci) => <TableCell key={ci} className="whitespace-normal [overflow-wrap:anywhere]">{typeof c === "string" ? c : <CellView c={c} />}</TableCell>)}</TableRow>)}</TableBody>
          </Table>
          <ScrollBar orientation="horizontal" />
        </ScrollArea>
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
        <fieldset className="my-3 min-w-0 border-0 p-0">
          <legend className="font-semibold">{b.label}</legend>
          {b.hint !== undefined ? <p className="my-1 text-xs text-muted-foreground">{b.hint}</p> : null}
          <RadioGroup value={b.items.find((i) => i.checked)?.id ?? ""} onValueChange={(v) => send({ type: "action", action: b.action, target: v })} className="mt-1 gap-2">
            {b.items.map((it) => (
              <div key={it.id} className="flex items-start gap-2">
                <RadioGroupItem value={it.id} id={`radio-${it.id}`} data-key={`radio:${it.id}`} aria-describedby={`radio-${it.id}-text`} className="mt-0.5" />
                <Label htmlFor={`radio-${it.id}`} className="grid gap-0.5 font-normal"><span className="font-semibold">{it.label}</span><span id={`radio-${it.id}-text`} className="text-muted-foreground">{it.text}</span></Label>
              </div>
            ))}
          </RadioGroup>
        </fieldset>
      );
    case "search": return <SearchBox b={b} />;
    case "tabs":
      // The panel of a tab is the page itself (the host navigates), so the triggers carry no aria-controls to a panel that is not here.
      return (
        <Tabs value={b.items.find((x) => x.active)?.route ?? ""} onValueChange={(route) => { const x = b.items.find((y) => y.route === route); if (x !== undefined) press({ label: x.label, route: x.route }); }} className="my-2">
          <TabsList variant="line" aria-label={b.label} className="group-data-horizontal/tabs:h-auto w-full flex-wrap justify-start border-b p-0">
            {b.items.map((x) => (
              <TabsTrigger key={x.route} value={x.route} data-key={`tab:${x.route}`} aria-controls={undefined} className="h-auto max-w-full flex-none px-3 py-1.5 text-[length:1em] whitespace-normal [overflow-wrap:anywhere] after:bottom-0">{x.label}</TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      );
  }
}

export function Blocks({ blocks }: { blocks: Block[] }) {
  return <>{blocks.map((b, i) => <BlockView key={i} b={b} />)}</>;
}
