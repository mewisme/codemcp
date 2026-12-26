import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { Icon } from "@/components/app/icon";
import { TONE_TEXT, toneOf } from "@/components/app/tone";
import type { SidebarView } from "@/ui/presentation/sidebar-protocol";
import { press, useSidebarView } from "./bridge";
import { IconButton, Menu, Row } from "./parts";

/** Gives the focus back to the control that had it when an update replaced its element. */
function useKeptFocus(view: SidebarView | undefined): void {
  const focused = useRef<string>(undefined);
  useEffect(() => {
    const note = (e: FocusEvent): void => { focused.current = e.target instanceof HTMLElement ? e.target.dataset["focus"] : undefined; };
    document.addEventListener("focusin", note);
    return () => document.removeEventListener("focusin", note);
  }, []);
  useLayoutEffect(() => {
    if (focused.current !== undefined && document.activeElement === document.body) document.querySelector<HTMLElement>(`[data-focus="${CSS.escape(focused.current)}"]`)?.focus({ preventScroll: true });
  }, [view]);
}

function Section({ id, title, action, children }: { id: string; title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="sb-section">
      <div className="sb-head">
        <h2 id={id}>{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function Tasks({ tasks }: { tasks: SidebarView["tasks"] }) {
  const { notice, more, help } = tasks;
  return (
    <Section id="sb-tasks" title={tasks.title} action={help ? <IconButton action={help} focus="ag.how" /> : null}>
      {notice ? (
        <div className="sb-notice">
          <Icon name={notice.icon} className={TONE_TEXT[toneOf(notice.tone)]} />
          <div>
            <p className="sb-notice-title">{notice.title}</p>
            {notice.text ? <p>{notice.text}</p> : null}
            {notice.action ? <button type="button" className="sb-link" data-focus="ag.notice" onClick={() => press(notice.action!.key)}>{notice.action.label}</button> : null}
          </div>
        </div>
      ) : null}
      {tasks.groups.map((g) => (
        <div key={g.id} role="group" aria-labelledby={`sb-group-${g.id}`}>
          <h3 id={`sb-group-${g.id}`} className="sb-group">{g.title} <span>{g.rows.length}</span></h3>
          <ul>{g.rows.map((r) => <Row key={r.id} row={r} />)}</ul>
        </div>
      ))}
      {more ? <button type="button" className="sb-link" data-focus="ag.more" onClick={() => press(more.key)}>{more.label}</button> : null}
    </Section>
  );
}

export function App() {
  const view = useSidebarView();
  useKeptFocus(view);
  useEffect(() => {
    if (view) document.getElementById("app")?.removeAttribute("aria-busy");
  }, [view]);
  if (!view) return <div className="sb-skeleton" aria-hidden="true"><i /><i /><i /><i /><i /></div>;
  const { header, workspace, accounts } = view;
  return (
    <main className="sb">
      <header className="sb-header">
        <span className="cm-brand-mark sb-mark" aria-hidden="true" />
        <h1>{header.title}</h1>
        <IconButton action={header.open} focus="header/open" />
        <Menu actions={header.menu} label={header.menuLabel} focus="header/menu" />
      </header>
      <Section id="sb-workspace" title={workspace.title}>
        <ul>{workspace.rows.map((r) => <Row key={r.id} row={r} />)}</ul>
      </Section>
      <Tasks tasks={view.tasks} />
      <Section id="sb-accounts" title={accounts.title}>
        <ul>{accounts.rows.map((r) => <Row key={r.id} row={r} />)}</ul>
      </Section>
      <p className="sr-only" aria-live="polite" aria-atomic="true">{view.announcement}</p>
    </main>
  );
}
