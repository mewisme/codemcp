import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { Card } from "@/components/ui/card";
import { t } from "@/lib/i18n";
import { Code, Facts, Managed, Notice, PermissionList, Pick, Previews } from "./blocks";
import { secondsLeft, type DecisionController } from "@/ui/decision-controller";
import type { DecisionView, SectionView } from "@/ui/decision-model";

function Section({ s, c, labels }: { s: SectionView; c: DecisionController; labels: DecisionView["labels"] }) {
  switch (s.kind) {
    case "alert": return <Notice role={s.role}>{s.text}</Notice>;
    case "facts": return <Card className="px-4 text-[length:1em]"><Facts facts={s.facts} /></Card>;
    case "managed": return <Managed s={s} />;
    case "code": return <Code s={s} />;
    case "previews": return <Previews s={s} c={c} />;
    case "pick": return <Pick s={s} c={c} labels={labels} />;
    case "list": return <PermissionList s={s} labels={labels} />;
  }
}

const format = (s: number): string => (s === 0 ? t("web.legacy.approval_detail.n_0_s_expired") : s >= 60 ? t("web.common.value_min_min_s", { value: Math.floor(s / 60), min: String(s % 60).padStart(2, "0") }) : t("web.common.value_s", { value: s }));

/** The countdown the host does not rely on: at zero it only takes Allow and Approve away. */
function Countdown({ view, c }: { view: DecisionView; c: DecisionController }) {
  const until = view.countdown.expiresAtUnixMs;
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
    <p className="m-0 text-muted-foreground">
      {view.countdown.before}<span role="timer" aria-live="off" className="font-semibold tabular-nums">{left === undefined ? view.countdown.initial : format(left)}</span>{view.countdown.after}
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
  const scopeId = useId();
  useEffect(() => {
    // The safe answer has the focus when the page opens.
    deny.current?.focus();
    const key = (e: KeyboardEvent): void => { if (e.key === "Escape") c.escape(); };
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("keydown", key); };
  }, [c]);
  const a = view.actions;
  const btn = "h-auto min-h-8 max-w-full whitespace-normal px-3 py-1 text-center [overflow-wrap:anywhere]";
  return (
    <div className="@container/decision cc-decision-page flex h-dvh min-h-0 w-full min-w-0 flex-col">
      <main aria-labelledby="decision-title" tabIndex={0} className="cc-decision-content min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        <div className="cc-decision-body mx-auto flex w-full max-w-4xl min-w-0 flex-col">
          <h1 id="decision-title" className="m-0 text-2xl font-semibold leading-tight tracking-[-0.03em] [overflow-wrap:anywhere]">{view.title}</h1>
          {view.lead !== undefined && <p className="m-0 font-semibold">{view.lead}</p>}
          {view.sections.map((s, i) => <Section key={i} s={s} c={c} labels={view.labels} />)}
          <p className="m-0 text-muted-foreground">{view.footer}</p>
        </div>
      </main>
      <Separator />
      <footer className="cc-decision-footer max-h-[55%] shrink-0 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-4xl min-w-0 flex-col gap-2">
          {/* The buttons come first: when the page is short the footer scrolls, and what scrolls away is the text, never a decision. */}
          <div className="flex flex-wrap items-center gap-2">
            {a.positive !== undefined && (
              <Button type="button" size="lg" className={btn} data-choice={view.page === "approval" ? "allowOnce" : "approve"} disabled={!c.can(view.page === "approval" ? "allowOnce" : "approve")} onClick={() => { c.decide(view.page === "approval" ? "allowOnce" : "approve"); }}>{a.positive.label}</Button>
            )}
            {a.session !== undefined && (
              <Button type="button" size="lg" variant="secondary" className={btn} data-choice="allowSession" aria-describedby={scopeId} disabled={!c.can("allowSession")} onClick={() => { c.decide("allowSession"); }}>{a.session.label}</Button>
            )}
            <Button ref={deny} type="button" size="lg" variant="secondary" className={btn} data-choice="deny" disabled={st.sent} autoFocus onClick={() => { c.decide("deny"); }}>{a.deny.label}</Button>
          </div>
          {a.session !== undefined && <p id={scopeId} className="m-0 text-muted-foreground [overflow-wrap:anywhere]">{a.session.scope}</p>}
          <Countdown view={view} c={c} />
        </div>
      </footer>
    </div>
  );
}