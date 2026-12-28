import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "cn";
import { Icon } from "@/components/app/icon";
import { t } from "@/lib/i18n";
import { Textarea } from "@/components/ui/textarea";
import { Code, Compare, Details, Facts, Markdown, Notice, PermissionList, Pick, Previews, SelectionSummary, Subagent } from "./blocks";
import { secondsLeft, type DecisionController } from "@/ui/decision-controller";
import type { DecisionView, SectionView } from "@/ui/decision-model";

function Section({ s, c, labels }: { s: SectionView; c: DecisionController; labels: DecisionView["labels"] }) {
  switch (s.kind) {
    case "alert": return <Notice role={s.role} detail={s.detail}>{s.text}</Notice>;
    case "facts": return <Facts facts={s.facts} />;
    case "compare": return <Compare s={s} />;
    case "details": return <Details s={s} />;
    case "text": return <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{s.text}</p>;
    case "subagent": return <Subagent s={s} />;
    case "code": return <Code s={s} c={c} />;
    case "markdown": return <Markdown s={s} />;
    case "previews": return <Previews s={s} c={c} />;
    case "pick": return <Pick s={s} c={c} labels={labels} />;
    case "list": return <PermissionList s={s} labels={labels} />;
  }
}

const format = (s: number): string => (s === 0 ? t("web.legacy.approval_detail.n_0_s_expired") : s >= 60 ? t("web.common.value_min_min_s", { value: Math.floor(s / 60), min: String(s % 60).padStart(2, "0") }) : t("web.common.value_s", { value: s }));

/** The countdown the host does not rely on: at zero it only takes Allow and Approve away. */
function Countdown({ countdown, c }: { countdown: NonNullable<DecisionView["countdown"]>; c: DecisionController }) {
  const until = countdown.expiresAtUnixMs;
  const [left, setLeft] = useState<number | undefined>(undefined);
  useEffect(() => {
    const tick = (): void => {
      const s = secondsLeft(until, Date.now());
      setLeft(s);
      if (s === 0) { c.expire(); clearInterval(timer); }
    };
    const timer = setInterval(tick, 1000);
    tick();
    return () => { clearInterval(timer); };
  }, [until, c]);
  return (
    <p className="m-0 flex items-center gap-1.5 text-xs text-muted-foreground">
      <Icon name="clock" />
      <span>{countdown.before}<span role="timer" aria-live="off" className="font-semibold tabular-nums">{left === undefined ? countdown.initial : format(left)}</span>{countdown.after}</span>
    </p>
  );
}

/**
 * The page: content scrolls inside a bounded region while the decision buttons stay in a footer that never scrolls away. Layout
 * follows the container (the editor tab, the narrow sidebar), not the viewport.
 */
export function DecisionPage({ view, controller: c }: { view: DecisionView; controller: DecisionController }) {
  const st = useSyncExternalStore(c.subscribe, c.snapshot);
  const deny = useRef<HTMLButtonElement>(null);
  const commentId = useId();
  const scopeId = useId();
  useEffect(() => {
    // The safe answer has the focus when the page opens.
    deny.current?.focus();
    const key = (e: KeyboardEvent): void => { if (e.key === "Escape") c.escape(); };
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("keydown", key); };
  }, [c]);
  const a = view.actions;
  const plan = view.page === "work-plan";
  const pick = view.sections.find((s) => s.kind === "pick");
  const btn = "h-auto min-h-8 max-w-full whitespace-normal px-3.5 py-1 text-center [overflow-wrap:anywhere]";
  return (
    <div className="@container/decision cc-decision-page flex h-dvh min-h-0 w-full min-w-0 flex-col">
      <header className="cc-decision-header">
        <span className="cm-brand-mark" aria-hidden="true" />
        <span className="min-w-0 truncate font-semibold">{view.tool === undefined ? "CodeMCP" : `CodeMCP · ${view.tool}`}</span>
        {view.workspace !== undefined && <span className="ms-auto min-w-0 truncate text-muted-foreground" title={view.workspace}>{view.workspace}</span>}
      </header>
      <main aria-labelledby="decision-title" tabIndex={0} className="cc-decision-content min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        <div className="cc-decision-body mx-auto flex w-full min-w-0 flex-col">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <h1 id="decision-title" className="cc-page-title">{view.title}</h1>
            {view.meta !== undefined && <span className="ms-auto text-muted-foreground">{view.meta}</span>}
            <span role="status" className="cc-decision-state">
              <Icon name={st.sent ? "check" : st.expired ? "circle-slash" : "clock"} />
              {st.sent ? t("web.approval.decision_sent") : st.expired ? t("web.approval.expired") : t("web.approval.awaiting_decision")}
            </span>
          </div>
          {view.lead !== undefined && <p className="m-0">{view.lead}</p>}
          {view.sections.map((s, i) => <Section key={i} s={s} c={c} labels={view.labels} />)}
          <section className="flex min-w-0 flex-col gap-1" aria-label={t("web.approval.decision_scope")}>
            <h2 className="cc-decision-label">{t("web.approval.decision_scope")}</h2>
            {view.scope !== undefined && <p className="m-0">{view.scope}</p>}
            <p className="m-0 text-muted-foreground">{view.footer}</p>
          </section>
        </div>
      </main>
      <footer className="cc-decision-footer max-h-[55%] shrink-0 overflow-y-auto">
        <div className="cc-decision-column mx-auto flex w-full min-w-0 flex-col gap-2">
          {plan && a.comment !== undefined && (
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={commentId} className="font-semibold">{a.comment.label}</label>
              <Textarea id={commentId} rows={2} maxLength={4000} value={st.comment} disabled={st.sent} placeholder={a.comment.placeholder} onChange={(e) => { c.setComment(e.target.value); }} />
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="flex min-w-0 flex-col gap-0.5">
              {pick !== undefined && <SelectionSummary s={pick} picked={st.picked} />}
              {view.note !== undefined && <p className="m-0 flex items-center gap-1.5 text-muted-foreground"><Icon name="lock" />{view.note}</p>}
              {view.countdown !== undefined && <Countdown countdown={view.countdown} c={c} />}
            </div>
            {/* The safe answer comes first and has the focus; Allow once and Approve are never the focused default. */}
            <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
              {plan && a.close !== undefined && (
                <Button ref={deny} type="button" size="lg" variant="secondary" className={btn} data-choice="close" disabled={st.sent} autoFocus onClick={() => { c.decide("close"); }}>{a.close.label}</Button>
              )}
              {plan ? (
                <Button type="button" size="lg" variant="secondary" className={btn} data-choice="reject" disabled={!c.can("reject")} onClick={() => { c.decide("reject"); }}>{a.deny.label}</Button>
              ) : (
                <Button ref={deny} type="button" size="lg" variant="outline" className={cn(btn, "text-destructive")} data-choice="deny" disabled={st.sent} autoFocus onClick={() => { c.decide("deny"); }}>{a.deny.label}</Button>
              )}
              {a.session !== undefined && (
                <Button type="button" size="lg" variant="secondary" className={btn} data-choice="allowSession" aria-describedby={scopeId} disabled={!c.can("allowSession")} onClick={() => { c.decide("allowSession"); }}>{a.session.label}</Button>
              )}
              {plan && a.approveEnd !== undefined && (
                <Button type="button" size="lg" variant="secondary" className={btn} data-choice="approveEnd" disabled={!c.can("approveEnd")} onClick={() => { c.decide("approveEnd"); }}>{a.approveEnd.label}</Button>
              )}
              {a.positive !== undefined && (
                <Button type="button" size="lg" variant="default" className={btn} data-choice={view.page === "approval" ? "allowOnce" : "approve"} disabled={!c.can(view.page === "approval" ? "allowOnce" : "approve")} onClick={() => { c.decide(view.page === "approval" ? "allowOnce" : "approve"); }}>{a.positive.label}</Button>
              )}
            </div>
          </div>
          {a.session !== undefined && <p id={scopeId} className="m-0 text-right text-xs text-muted-foreground [overflow-wrap:anywhere]">{a.session.scope}</p>}
        </div>
      </footer>
    </div>
  );
}
