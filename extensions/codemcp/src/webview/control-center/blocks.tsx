// Draws the blocks the extension host sends. The host decides every word, status, permission and button; this file only
// presents them (text nodes only: nothing the host sends is ever inserted as markup).
import * as React from "react";
import type { Badge, Block, Cell, Item as HostItem, Picker, Row } from "@/ui/presentation/blocks";
import { send } from "@/lib/bridge";
import { announce } from "@/lib/host-state";
import { t } from "@/lib/i18n";
import { cn } from "cn";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { AuthPolicyBlock } from "@/webview/control-center/auth-policy-editor";
import { TokenEditorBlock } from "@/webview/control-center/token-editor";
import { PayloadBlock, SourceBlock } from "@/webview/control-center/payload-blocks";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ActionButton, ActionGroup } from "@/components/app/action-button";
import { Icon } from "@/components/app/icon";
import { keyOf, press } from "@/components/app/press";
import { StatusBadge } from "@/components/app/status-badge";
import { MorphChevron } from "@/components/app/morph-chevron";
import { ToneStatus } from "@/components/app/tone-status";
import { SystemNoticeBanner } from "@/components/registry/localmode/system-notice-banner";
import { ChartBlock, TimelineBlock } from "@/webview/control-center/chart-blocks";
import { TONE_TEXT, toneOf } from "@/components/app/tone";
import { FormBlock } from "@/webview/control-center/forms/form-block";
import { RoutingEditor } from "@/webview/control-center/routing-editor";
import { EndpointCreateForm, ProviderForm } from "@/webview/control-center/endpoint-forms";
import { OverflowMenu, TabBar } from "@/webview/control-center/tab-bar";
import { copyText } from "@/lib/copy-text";
import { Switch } from "@/components/ui/switch";
import { SettingsGroupsBlock } from "@/webview/control-center/forms/settings-groups";
import { GridBlock } from "@/webview/control-center/tables/grid-block";
import { textFlow } from "@/webview/control-center/tables/grid-model";
import { noticePoints } from "@/webview/control-center/notice-format";
import { SplitBlock, useInlineDetail } from "@/webview/control-center/split-block";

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


/** A state said in words with its own mark; colour is only an extra cue. */
export function StatusText({ s }: { s: Badge }) {
  return <span className={cn("cc-status", toneClass(s.tone))}>{s.icon ? <Icon name={s.icon} /> : null}<span>{s.label}</span></span>;
}

function RowView({ r }: { r: Row }) {
  const textId = React.useId();
  const [open, setOpen] = React.useState(() => r.open === true ? !folded.has(`closed:row:${r.id}`) : folded.has(`open:row:${r.id}`));
  const toggle = (): void => {
    setOpen(!open);
    folded.delete(`${open ? "open" : "closed"}:row:${r.id}`);
    folded.add(`${open ? "closed" : "open"}:row:${r.id}`);
  };
  // In a narrow master/detail region the details of the selected row open right under it.
  const inline = useInlineDetail(r.selected === true);
  const expands = r.go !== undefined && inline !== undefined;
  return (
    <>
    <li className="cc-row" data-id={r.id} data-selected={r.selected === true ? "true" : undefined} data-expanded={expands && inline.expanded ? "true" : undefined} data-go={r.go !== undefined || r.body !== undefined ? "true" : undefined}>
      {r.lead !== undefined ? <span className="cc-row-lead">{r.lead}</span> : null}
      {r.icon !== undefined ? <span aria-hidden="true" className="cc-tile"><Icon name={r.icon} /></span> : null}
      <span className="cc-row-copy">
        {r.go !== undefined
          ? <button type="button" className="cc-row-title cc-row-hit" data-key={keyOf(r.go)} aria-describedby={r.text ? textId : undefined} aria-current={r.selected === true ? "true" : undefined} aria-expanded={expands ? inline.expanded : undefined} onClick={() => press(r.go!)}>{r.title}</button>
          : r.body !== undefined
            ? <button type="button" className="cc-row-title cc-row-hit" data-key={`row:${r.id}`} aria-expanded={open} aria-describedby={r.text ? textId : undefined} onClick={toggle}>{r.title}</button>
            : <span className="cc-row-title">{r.title}</span>}
        {r.text ? <span id={textId} className="cc-row-text">{r.text}</span> : null}
      </span>
      {r.status ? <span className="cc-row-status"><StatusText s={r.status} /></span> : null}
      {r.aside !== undefined || r.button !== undefined || r.buttons?.length || r.picker !== undefined || r.toggle !== undefined ? (
        <span className="cc-row-end">
          {r.aside ? <span className="cc-row-aside">{r.aside}</span> : null}
          {r.button ? <span className="cc-row-button"><ActionButton b={r.button} quiet /></span> : null}
          {r.buttons?.map((x) => <span key={keyOf(x)} className="cc-row-button"><ActionButton b={x} quiet /></span>)}
          {r.picker ? <span className="cc-row-button"><PickerView p={r.picker} /></span> : null}
          {r.toggle ? <span className="cc-row-button"><Switch checked={r.toggle.on} aria-label={r.toggle.label} data-key={keyOf(r.toggle)} onCheckedChange={() => press(r.toggle!)} /></span> : null}
        </span>
      ) : null}
      {r.go !== undefined ? <Icon name={expands && inline.expanded ? "chevron-down" : "chevron-right"} className="cc-row-chevron" /> : null}
      {r.body !== undefined ? <Icon name={open ? "chevron-down" : "chevron-right"} className="cc-row-chevron" /> : null}
      {r.body !== undefined && open ? <div className="cc-row-body"><Blocks blocks={r.body} /></div> : null}
    </li>
    {inline?.slot ? <li className="cc-row-detail">{inline.slot}</li> : null}
    </>
  );
}

function CardView({ b }: { b: Extract<Block, { t: "card" }> }) {
  const actions = [...(b.button ? [{ ...b.button, primary: true }] : []), ...(b.buttons ?? [])];
  return (
    <section className="cc-card" data-tone={b.tone} data-stack={b.text !== undefined && actions.length > 1 ? "true" : undefined}>
      <div className="cc-card-head">
        {b.icon !== undefined ? <span aria-hidden="true" className={cn("cc-card-icon", toneClass(b.tone))}><Icon name={b.icon} /></span> : null}
        <div className="cc-row-copy">
          <strong className="cc-row-title">{b.title}</strong>
          {b.text ? <p className="cc-row-text">{b.text}</p> : null}
          {b.link ? <span className="mt-1"><ActionButton b={{ ...b.link, link: true }} /></span> : null}
        </div>
        {b.status !== undefined || actions.length > 0 ? (
          <div className="cc-card-actions">
            {b.status ? <StatusText s={b.status} /> : null}
            <ActionGroup items={actions} />
          </div>
        ) : null}
      </div>
      {b.body?.length ? <div className="cc-card-body"><Blocks blocks={b.body} /></div> : null}
    </section>
  );
}

function PickerView({ p }: { p: Picker }) {
  return (
    <Select value={p.value} onValueChange={(v) => send({ type: "action", action: p.action, target: v })}>
      <SelectTrigger size="sm" className="cc-picker" aria-label={p.label} data-key={`pick:${p.id}`}><SelectValue /></SelectTrigger>
      <SelectContent>{p.options.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
    </Select>
  );
}

export function CellView({ c }: { c: Cell }) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1", toneClass(c.tone), c.strong === true && "font-semibold")}>
      {c.icon !== undefined ? <Icon name={c.icon} /> : null}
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

function ItemRow({ i, actionLayout, aligned }: { i: HostItem; actionLayout?: "card"; /** The state has its own column in the list's grid. */ aligned: boolean }) {
  const select = i.select;
  const cardActions = actionLayout === "card" && (i.actions?.length ?? 0) > 0;
  const progressId = React.useId();
  return (
    <Item asChild className={cn("items-start gap-x-4 gap-y-2 text-[length:1em]", !aligned && "@container/row", cardActions && "cc-action-card")}>
      <li data-id={i.id}>
        <ItemContent className="min-w-0 basis-56 gap-0">
          <ItemTitle className="cc-item-title line-clamp-none w-full flex-wrap items-center gap-x-2 gap-y-1 text-[length:1em] leading-normal">
            {select !== undefined
              ? <button type="button" className="min-w-0 text-left font-medium leading-5 [overflow-wrap:anywhere] hover:text-(--ds-accent-text) hover:underline" data-key={keyOf(select)} aria-current={i.selected === true ? "true" : undefined} title={i.title} onClick={() => press(select)}>{i.title}</button>
              : <span className="min-w-0 font-medium leading-5 [overflow-wrap:anywhere]">{i.title}</span>}
            {i.status && !aligned ? <StatusBadge s={i.status} /> : null}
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
        {i.status && aligned ? <span className="cc-item-status"><StatusText s={i.status} /></span> : null}
        {i.actions?.length || i.menu?.length ? <ItemActions className={cn("max-w-full flex-wrap @md/row:ms-auto", cardActions && "cc-action-card-actions")}>{i.actions?.length ? <ActionGroup items={i.actions} /> : null}{i.menu?.length ? <OverflowMenu items={i.menu} label={t("web.tabs.more_actions", { section: i.title })} /> : null}</ItemActions> : null}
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
/** One field of the pairing card with its Copy button inside it. */
function CopyField({ label, value, concealed, extra }: { label: string; value: string; concealed?: boolean; extra?: React.ReactNode }) {
  return (
    <div className="cc-pair-field">
      <div className="cc-pair-label"><span>{label}</span>{extra}</div>
      <div className="cc-pair-value">
        <code data-slot="copy-text" aria-hidden={concealed === true ? "true" : undefined}>{value}</code>
        <Button type="button" size="icon-sm" variant="ghost" data-key={`copy:${label}`} aria-label={t("web.control_center.copy_value", { label })} title={t("web.control_center.copy_value", { label })}
          onClick={() => { void copyText(value).then((ok) => ok
            ? announce("info", t("web.legacy.control_center.copied_label", { label }))
            : announce("error", t("web.legacy.control_center.could_not_copy_select_the_text"))); }}><Icon name="copy" /></Button>
      </div>
    </div>
  );
}

function PairingCard({ b }: { b: Extract<Block, { t: "pairing" }> }) {
  return (
    <div className="cc-pair">
      {b.qr !== undefined ? <img className="cc-pair-qr" src={`data:image/svg+xml;base64,${btoa(b.qr)}`} alt={b.qrLabel} width={224} height={224} /> : null}
      <div className="cc-pair-fields">
        <CopyField label={b.codeLabel} value={b.code} concealed extra={<Countdown b={{ t: "countdown", label: b.countdownLabel, expiresAtMs: b.expiresAtMs }} />} />
        <CopyField label={b.linkLabel} value={b.link} />
        <div className="cc-pair-actions">
          <ActionButton b={b.open} />
          <ActionButton b={b.cancel} />
        </div>
      </div>
    </div>
  );
}

function CopyRow({ b }: { b: Extract<Block, { t: "copy" }> }) {
  const copy = (): void => {
    void copyText(b.text).then((ok) => ok
      ? announce("info", t("web.legacy.control_center.copied_label", { label: b.label }))
      : announce("error", t("web.legacy.control_center.could_not_copy_select_the_text")));
  };
  return (
    <div data-slot="copy-row" className="cc-copy-row grid gap-1.5">
      <span data-slot="copy-label" className="text-xs text-muted-foreground">{b.label}</span>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <code data-slot="copy-text" className="min-w-0 flex-1 rounded-md border bg-muted px-2 py-1 font-mono text-xs [overflow-wrap:anywhere]" aria-hidden={b.concealed === true ? "true" : undefined}>{b.text}</code>
        <Button type="button" size="sm" variant="secondary" data-key={`copy:${b.label}`} onClick={copy}><Icon name="copy" /><span>{t("web.legacy.control_center.copy")}</span></Button>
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
      <Input id={id} type="search" data-key="search" autoComplete="off" spellCheck={false} defaultValue={b.value} placeholder={b.label}
        onChange={(e) => { const v = e.currentTarget.value; if (timer.current !== undefined) clearTimeout(timer.current); timer.current = setTimeout(() => send({ type: "filter", value: v.slice(0, 64) }), 250); }} />
    </div>
  );
}

function Disclosure({ b }: { b: Extract<Block, { t: "disclosure" }> }) {
  const [open, setOpen] = React.useState(() => (b.open === true && !folded.has(`closed:${b.summary}`)) || folded.has(`open:${b.summary}`));
  return (
    <Collapsible open={open} onOpenChange={(o) => { setOpen(o); folded.delete(`open:${b.summary}`); folded.delete(`closed:${b.summary}`); folded.add(`${o ? "open" : "closed"}:${b.summary}`); }} className="cc-disclosure">
      <div className="cc-disclosure-line">
        <CollapsibleTrigger className={cn("cc-disclosure-trigger", (b.icon !== undefined || b.text !== undefined || b.status !== undefined) && "cc-disclosure-row")} data-key={`disclosure:${b.summary}`}>
          {b.icon !== undefined || b.text !== undefined || b.status !== undefined ? (
            <>
              {b.icon !== undefined ? <span aria-hidden="true" className="cc-tile"><Icon name={b.icon} /></span> : null}
              <span className="cc-row-copy">
                <span className="cc-row-title">{b.summary}</span>
                {b.text ? <span className="cc-row-text">{b.text}</span> : null}
              </span>
              <span className="cc-row-end">{b.status ? <StatusText s={b.status} /> : null}<MorphChevron open={open} /></span>
            </>
          ) : <><MorphChevron open={open} /><span className="[overflow-wrap:anywhere]">{b.summary}</span></>}
        </CollapsibleTrigger>
        {b.aside ? <ActionButton b={{ ...b.aside, link: true }} /> : null}
      </div>
      <CollapsibleContent className="cc-disclosure-body"><Blocks blocks={b.blocks} /></CollapsibleContent>
    </Collapsible>
  );
}

export function BlockView({ b }: { b: Block }): React.ReactNode {
  switch (b.t) {
    case "heading": {
      const h = b.level === 2 ? <h2 className="cc-section-title">{b.text}</h2> : <h3 className="cc-subsection-title">{b.text}</h3>;
      return b.link ? <div className="cc-section-line">{h}<ActionButton b={{ ...b.link, link: true }} /></div> : h;
    }
    case "rows":
      if (b.items.length === 0 && b.empty) return <div className="cc-empty"><div className="cc-empty-title">{b.empty.title}</div><p className="cc-empty-text">{b.empty.text}</p></div>;
      return <ul aria-label={b.label} className="cc-rows">{b.items.map((r) => <RowView key={r.id} r={r} />)}</ul>;
    case "card": return <CardView b={b} />;
    case "status": return b.text === undefined
      ? <div className="cc-status-line"><StatusText s={b.status} />{b.aside ? <span className="cc-page-note">{b.aside}</span> : null}{b.menu?.length ? <OverflowMenu items={b.menu} label={t("web.tabs.more_actions", { section: b.status.label })} /> : null}</div>
      : (
        <div className="cc-summary">
          <span aria-hidden="true" className={cn("cc-card-icon", toneClass(b.status.tone))}><Icon name={b.status.icon} /></span>
          <div className="cc-row-copy">
            <strong className="cc-row-title">{b.status.label}</strong>
            <p className="cc-row-text">{b.text}</p>
          </div>
          {b.aside ? <span className="cc-page-note">{b.aside}</span> : null}
        </div>
      );
    case "toolbar":
      return (
        <div role="group" aria-label={b.label} className="cc-toolbar">
          {b.pickers?.map((p) => <PickerView key={p.id} p={p} />)}
          {b.lead ? <StatusText s={b.lead} /> : null}
          {b.leadButtons?.length ? <ActionGroup items={b.leadButtons} /> : null}
          <div className="cc-toolbar-end">
            {b.status ? <StatusText s={b.status} /> : null}
            {b.buttons?.length ? <ActionGroup items={b.buttons} /> : null}
          </div>
        </div>
      );
    case "progress": {
      return (
        <div className="cc-progress">
          <Progress value={b.value} aria-label={b.label} />
          <div className="cc-progress-line"><span>{b.text}</span>{b.aside ? <span>{b.aside}</span> : null}</div>
        </div>
      );
    }
    // Only a long paragraph is prose that needs a reading measure.
    case "text": return <p className={cn("cc-copy", b.wide !== true && b.text.length > 240 && "cc-reading", b.small === true && "text-xs text-muted-foreground", toneClass(b.tone))}>{b.text}</p>;
    case "banner":
      // A notice with no action is a state report (SystemNoticeBanner); a failure or something to act on keeps the full Alert.
      if (b.tone !== "error" && !b.actions?.length) {
        return <SystemNoticeBanner className="cc-alert cc-system-notice" tone={b.tone === "warn" ? "warning" : b.tone === "ok" ? "success" : "info"} icon={<Icon name={b.icon} />}><NoticeBody title={b.title} text={b.text} /></SystemNoticeBanner>;
      }
      return (
        <Alert className="cc-alert cc-alert-with-actions" data-tone={b.tone}>
          <div className="cc-alert-message">
            <span className={cn("cc-alert-icon", toneClass(b.tone))} aria-hidden="true"><Icon name={b.icon} /></span>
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
                {m.icon ? <Icon name={m.icon} /> : null}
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
                  <span className="cc-feature-icon"><Icon name={c.icon} /></span>
                  <span className="cc-feature-title">{c.title}</span>
                  <Icon name="chevron-right" className="cc-feature-arrow" />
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
          <section className="cc-empty">
            <div className="cc-empty-title">{b.empty.title}</div>
            <p className="cc-empty-text">{b.empty.text}</p>
            {b.empty.actions?.length ? <ActionGroup items={b.empty.actions} className="mt-2 justify-center" /> : null}
          </section>
        );
      }
      return <ul aria-label={b.label} data-actions={b.actionLayout} className={cn("cc-list", b.layout === "tiles" && "cc-list-tiles")}>{b.items.map((i) => <ItemRow key={i.id} i={i} actionLayout={b.actionLayout} aligned={b.layout !== "tiles" && b.actionLayout !== "card"} />)}</ul>;
    case "split": return <SplitBlock b={b} render={(x) => <Blocks blocks={x} />} />;
    case "settingsGroups": return <SettingsGroupsBlock b={b} />;
    case "facts":
      return (
        <dl className="cc-facts" aria-label={t("web.control_center.blocks.details")}>
          {b.items.map((f, i) => <div key={i} className="cc-fact"><dt>{f.k}</dt><dd>{f.v}</dd></div>)}
        </dl>
      );
    case "buttons": return b.menu?.length
      ? <div className="cc-action-line my-3 flex flex-wrap items-center gap-2"><ActionGroup items={b.items} label={b.label} /><OverflowMenu items={b.menu} label={t("web.tabs.more_actions", { section: b.label })} /></div>
      : <ActionGroup items={b.items} label={b.label} className="my-3" />;
    case "disclosure": return <Disclosure b={b} />;
    case "filters": {
      // One option of the group is always the active one (the host keeps the state), so it is a single-choice group.
      const active = b.items.find((f) => f.active);
      if (b.tabs === true) {
        return <TabBar label={b.label} actions={b.actions} menu={b.menu} tabs={b.items.map((f) => ({ value: `${f.action}:${f.target}`, key: `${f.action}:${f.target}`, label: f.label, ...(f.count !== undefined ? { count: f.count } : {}), active: f.active, select: () => press({ label: f.label, action: f.action, target: f.target }) }))} />;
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
      return <PayloadBlock b={b} />;
    case "source":
      return <SourceBlock b={b} />;
    case "steps": {
      const Tag = b.bullets === true ? "ul" : "ol";
      return <Tag aria-label={b.label} className={cn("cc-reading my-2 grid gap-1 pl-5", b.bullets === true ? "list-disc" : "list-decimal")}>{b.items.map((s, k) => <li key={k} className="[overflow-wrap:anywhere]">{s}</li>)}</Tag>;
    }
    case "terms":
      return <dl className="cc-terms">{b.items.map((item) => (
        <div key={item.term} className="cc-term"><dt>{item.term}</dt><dd>{item.text}</dd></div>
      ))}</dl>;
    case "table":
      return (
        <div role="region" aria-label={b.label} tabIndex={0} className="cc-static-table my-3 rounded-md border">
          <Table className="w-full table-auto">
            <caption className="sr-only">{b.label}</caption>
            <TableHeader><TableRow>{b.head.map((c) => <TableHead key={c} scope="col">{c}</TableHead>)}</TableRow></TableHeader>
            <TableBody>{b.rows.map((r, ri) => <TableRow key={ri}>{r.map((c, ci) => <TableCell key={ci} className={textFlow(typeof c === "string" ? c : c.text)}>{typeof c === "string" ? c : <CellView c={c} />}</TableCell>)}</TableRow>)}</TableBody>
          </Table>
        </div>
      );
    case "grid": return <GridBlock b={b} />;
    case "chart": return <ChartBlock b={b} />;
    case "timeline": return <TimelineBlock b={b} />;
    case "form": return <FormBlock form={b.form} bare={b.bare} />;
    case "routing": return <RoutingEditor view={b.view} />;
    case "endpointCreate": return <EndpointCreateForm key={b.selected ?? ""} b={b} />;
    case "providerForm": return <ProviderForm key={b.id} b={b} />;
    case "copy": return <CopyRow b={b} />;
    case "qr": return <figure className="my-3"><img className="max-w-full rounded-md bg-white p-2" src={`data:image/svg+xml;base64,${btoa(b.svg)}`} alt={b.label} width={224} height={224} /></figure>;
    case "pairing": return <PairingCard b={b} />;
    case "countdown": return <Countdown b={b} />;
    case "authPolicy": return <AuthPolicyBlock policy={b.policy} />;
    case "tokenEditor": return <TokenEditorBlock key={b.editor.key} editor={b.editor} />;
    case "search": return <SearchBox b={b} />;
    case "tabs":
      return <TabBar label={b.label} actions={b.actions} menu={b.menu} tabs={b.items.map((x) => ({ value: x.route, key: `tab:${x.route}`, label: x.label, ...(x.count !== undefined ? { count: x.count } : {}), active: x.active, select: () => press({ label: x.label, route: x.route }) }))} />;
  }
}

/** A list of rows, or a fold holding nothing else: it takes part in the columns shared down the page. */
const isRowList = (b: Block): boolean => b.t === "rows" || (b.t === "disclosure" && b.blocks.every((x) => x.t === "rows"));
/** What may sit between two such lists without ending the shared columns: each spans the whole width. */
const RIDES: Partial<Record<Block["t"], true>> = { heading: true, text: true, card: true, banner: true, buttons: true };

export function Blocks({ blocks }: { blocks: Block[] }) {
  const out: React.ReactNode[] = [];
  for (let i = 0; i < blocks.length; ) {
    // Sibling sections of rows are wrapped together, from the first heading or list to the last list, so their columns line up.
    let end = i;
    let lists = 0;
    if (blocks[i]!.t === "heading" || isRowList(blocks[i]!)) {
      for (let k = i; k < blocks.length; k++) {
        if (isRowList(blocks[k]!)) { lists++; end = k + 1; }
        else if (!RIDES[blocks[k]!.t]) break;
      }
    }
    if (lists < 2) {
      out.push(<BlockView key={i} b={blocks[i]!} />);
      i++;
      continue;
    }
    const start = i;
    out.push(<div key={`g${start}`} className="cc-row-groups">{blocks.slice(start, end).map((b, k) => <BlockView key={start + k} b={b} />)}</div>);
    i = end;
  }
  return <>{out}</>;
}