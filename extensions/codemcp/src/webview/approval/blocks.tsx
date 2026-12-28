import { Fragment, useMemo } from "react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Icon } from "@/components/app/icon";
import { CodeViewer } from "@/components/app/code-viewer";
import { languageOf } from "@/lib/highlight";
import { cn } from "cn";
import { t } from "@/lib/i18n";
import { MAX_PREVIEW_LINES, parseMarkdown, type Inline, type MdBlock } from "@/ui/markdown-lite";
import type { DecisionController } from "@/ui/decision-controller";
import type { DecisionView, FactView, SectionView } from "@/ui/decision-model";

type Of<K extends SectionView["kind"]> = Extract<SectionView, { kind: K }>;

/** Label and value pairs; long values (paths, ids, addresses) wrap anywhere instead of widening the page. */
export function Facts({ facts, label }: { facts: FactView[]; label?: string }) {
  return (
    <dl aria-label={label} className="cc-decision-facts m-0 grid grid-cols-1 gap-x-4 gap-y-1.5 @md/decision:grid-cols-[minmax(7rem,11rem)_minmax(0,1fr)]">
      {facts.map((f, i) => (
        <Fragment key={i}>
          <dt className="mt-1.5 text-muted-foreground @md/decision:mt-0">{f.label}</dt>
          <dd className={cn("m-0 mb-1.5 min-w-0 [overflow-wrap:anywhere] @md/decision:mb-0", f.strong && "font-semibold")}>{f.value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

export function Compare({ s }: { s: Of<"compare"> }) {
  return (
    <section aria-label={s.heading} className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-md border border-l-4 border-l-primary px-3 py-2">
      <div className="flex min-w-0 flex-col gap-0.5">
        <h2 className="m-0 flex items-center gap-1.5 text-[length:1em] font-semibold"><Icon name="shield" />{s.heading}</h2>
        <p className="m-0 text-muted-foreground [overflow-wrap:anywhere]">{s.text}</p>
      </div>
      <strong className="select-all text-[length:1.9em] font-bold tracking-widest [font-family:var(--vscode-editor-font-family,monospace)]">{s.code}</strong>
    </section>
  );
}

export function Details({ s }: { s: Of<"details"> }) {
  return (
    <details className="min-w-0">
      <summary className="cursor-pointer text-muted-foreground [overflow-wrap:anywhere]">{s.summary}</summary>
      <div className="mt-2 flex min-w-0 flex-col gap-2">
        <Facts facts={s.facts} />
        {s.lines !== undefined && <pre className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere] [font-family:var(--vscode-editor-font-family,monospace)]">{s.lines.join("\n")}</pre>}
      </div>
    </details>
  );
}

/** What Approve would grant, next to the buttons so it stays in view while the page scrolls. */
export function SelectionSummary({ s, picked }: { s: Of<"pick">; picked: readonly string[] }) {
  const rows = s.rows.filter((r) => r.offered && picked.includes(r.scope));
  const extra = rows.filter((r) => !r.requested);
  return (
    <div role="status" className="flex min-w-0 flex-col [overflow-wrap:anywhere]">
      <p className="m-0 font-semibold">{rows.length === 0 ? t("web.consent.nothing_selected") : t("web.consent.will_grant", { value: rows.map((r) => r.word).join(", ") })}</p>
      {extra.length > 0 && <p className="m-0 text-warning">{t("web.consent.added_beyond_request", { value: extra.map((r) => r.word).join(", ") })}</p>}
    </div>
  );
}

export function Notice({ role, children, detail }: { role: "alert" | "note"; children: string; detail?: string }) {
  return (
    <Alert role={role} className={cn("cc-decision-notice flex items-start gap-2 font-medium", role === "alert" && "border-l-4 border-l-warning")}>
      <Icon name={role === "alert" ? "warning" : "info"} className={cn("cc-decision-notice-icon", role === "alert" && "text-warning")} />
      <span className="min-w-0 leading-5 [overflow-wrap:anywhere]">{children}{detail !== undefined && <span className="block font-normal text-muted-foreground">{detail}</span>}</span>
    </Alert>
  );
}

/** Text the user must read in full. It scrolls inside a bounded, labelled, focusable region and wraps long lines, so nothing to approve hides off to the side. */
export function Code({ s, c }: { s: Of<"code">; c: DecisionController }) {
  const sent = c.snapshot().sent;
  return (
    <section className="flex min-w-0 flex-col gap-2" aria-label={s.label ?? s.heading}>
      {s.alert !== undefined && <Notice role="alert">{s.alert}</Notice>}
      <CodeViewer
        text={s.text}
        title={s.heading}
        headed
        label={s.heading}
        diff={s.diff}
        language={s.diff ? "text" : languageOf(`${s.heading} ${s.language ?? ""}`)}
        numbered={!s.diff}
        wrap
        notes={s.open?.map((p) => (
          <Button key={p.previewId} type="button" variant="ghost" size="sm" data-preview={p.previewId} title={p.title} disabled={sent} className="h-auto min-h-7 max-w-full whitespace-normal py-0.5 text-left" onClick={() => { c.openPreview(p.previewId); }}>
            <Icon name="link-external" />
            <span className="[overflow-wrap:anywhere]">{p.label}</span>
          </Button>
        ))}
      />
    </section>
  );
}

/** A safe preview of Markdown: the host sent text, `parseMarkdown` turned it into data, and only React elements are drawn (nothing is ever markup). */
export function Markdown({ s }: { s: Of<"markdown"> }) {
  const { blocks, cut } = useMemo(() => parseMarkdown(s.text), [s.text]);
  return (
    <section className="flex min-w-0 flex-col gap-2" aria-label={s.heading}>
      <h2 className="cc-decision-label">{s.heading}</h2>
      {cut && <Notice role="note">{t("web.plan_review.the_preview_stops_after_the_first_lines_the_source_below_is_complete", { value: MAX_PREVIEW_LINES })}</Notice>}
      <div role="region" tabIndex={0} aria-label={s.heading} className="max-h-[min(58vh,680px)] min-w-0 overflow-auto rounded-md border p-3 leading-normal [overflow-wrap:anywhere]">
        {blocks.map((b, i) => <MdNode key={i} b={b} />)}
      </div>
    </section>
  );
}

function Runs({ items }: { items: Inline[] }) {
  return (
    <>
      {items.map((r, i) => {
        switch (r.kind) {
          case "text": return <Fragment key={i}>{r.text}</Fragment>;
          case "code": return <code key={i} className="rounded bg-[var(--vscode-textCodeBlock-background,var(--muted))] px-1 [font-family:var(--vscode-editor-font-family,monospace)]">{r.text}</code>;
          case "strong": return <strong key={i}><Runs items={r.children} /></strong>;
          case "em": return <em key={i}><Runs items={r.children} /></em>;
        }
      })}
    </>
  );
}

const HEADING_CLASS = "m-0 mt-3 mb-1 font-semibold";

function MdNode({ b }: { b: MdBlock }) {
  switch (b.kind) {
    case "heading": return <p role="heading" aria-level={b.level} className={cn(HEADING_CLASS, b.level <= 2 ? "text-[length:1.2em]" : "text-[length:1.05em]")}><Runs items={b.inline} /></p>;
    case "paragraph": return <p className="m-0 mb-2"><Runs items={b.inline} /></p>;
    case "quote": return <blockquote className="m-0 mb-2 border-l-4 pl-3 text-muted-foreground"><Runs items={b.inline} /></blockquote>;
    case "rule": return <hr className="my-3" />;
    case "code": return <pre className="m-0 mb-2 overflow-auto whitespace-pre-wrap rounded border bg-[var(--vscode-textCodeBlock-background,var(--card))] p-2 [font-family:var(--vscode-editor-font-family,monospace)]">{b.text}</pre>;
    case "list": {
      const items = b.items.map((it, i) => <li key={i}><Runs items={it} /></li>);
      return b.ordered ? <ol className="m-0 mb-2 list-decimal pl-6">{items}</ol> : <ul className="m-0 mb-2 list-disc pl-6">{items}</ul>;
    }
  }
}

export function Subagent({ s }: { s: Of<"subagent"> }) {
  return (
    <Card className="gap-3 px-4 text-[length:1em]" role="group" aria-label={s.heading}>
      <h2 className="cc-decision-label">{s.heading}</h2>
      <Notice role="alert">{s.warning}</Notice>
      <Facts facts={s.facts} />
    </Card>
  );
}

export function Previews({ s, c }: { s: Of<"previews">; c: DecisionController }) {
  return (
    <section className="flex min-w-0 flex-col gap-2" aria-label={s.heading}>
      <h2 className="cc-decision-label">{s.heading}</h2>
      <div className="flex flex-wrap gap-2">
        {s.links.map((p) => (
          <PreviewButton key={p.previewId} id={p.previewId} label={p.label} c={c} />
        ))}
      </div>
      {s.notes.map((n, i) => <p key={i} className="m-0 text-muted-foreground [overflow-wrap:anywhere]">{n}</p>)}
    </section>
  );
}

function PreviewButton({ id, label, c }: { id: string; label: string; c: DecisionController }) {
  const sent = c.snapshot().sent;
  return (
    <Button type="button" variant="secondary" size="lg" data-preview={id} disabled={sent} className="h-auto min-h-8 max-w-full whitespace-normal py-1 text-left" onClick={() => { c.openPreview(id); }}>
      <Icon name="link-external" />
      <span className="[overflow-wrap:anywhere]">{label}</span>
    </Button>
  );
}

export function Pick({ s, c, labels }: { s: Of<"pick">; c: DecisionController; labels: DecisionView["labels"] }) {
  const st = c.snapshot();
  return (
    <fieldset className="m-0 min-w-0 rounded-lg border px-3 py-2">
      <legend className="px-1.5 font-semibold">{s.legend}</legend>
      <div className="divide-y">
        {s.rows.map((r, i) => {
          const id = `scope-${i}`;
          return (
            <div key={r.scope} className="flex items-start gap-2.5 py-2">
              <Checkbox
                id={id}
                data-scope={r.scope}
                className="mt-0.5"
                checked={r.offered && st.picked.includes(r.scope)}
                disabled={st.sent || !r.offered || (r.scope !== "control" && st.picked.includes("control"))}
                onCheckedChange={(v) => { c.setScope(r.scope, v === true); }}
              />
              <Label htmlFor={id} className="block min-w-0 flex-1 text-[length:1em] font-normal leading-normal [overflow-wrap:anywhere]">
                <strong>{r.word}</strong>
                {r.high && <Badge variant="outline" className="mx-1 align-middle text-warning">{labels.highRisk}</Badge>}
                {" — "}{r.help}
                <span className={cn("ms-1", r.requested ? "text-muted-foreground" : "text-warning")}>{r.requested ? labels.askedFor : t("web.consent.additional")}</span>
                {r.scope === "control" && <span className="ms-1 text-warning">· {t("web.consent.full_access")}</span>}
              </Label>
            </div>
          );
        })}
      </div>
      <p className="m-0 mt-1 text-muted-foreground">{s.hint}</p>
    </fieldset>
  );
}

export function PermissionList({ s, labels }: { s: Of<"list">; labels: DecisionView["labels"] }) {
  return (
    <fieldset className="m-0 min-w-0 rounded-lg border px-3 py-2">
      <legend className="px-1.5 font-semibold">{s.legend}</legend>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {s.rows.map((r, i) => (
          <li key={i} className="[overflow-wrap:anywhere]">
            <strong>{r.word}</strong>
            {r.high && <Badge variant="outline" className="mx-1 align-middle text-warning">{labels.highRisk}</Badge>}
            {" — "}{r.help}
          </li>
        ))}
      </ul>
    </fieldset>
  );
}