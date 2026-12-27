import { useEffect, useLayoutEffect, useRef } from "react";
import type { SidebarView } from "@/ui/presentation/sidebar-protocol";
import { useSidebarView } from "./bridge";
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

export function App() {
  const view = useSidebarView();
  useKeptFocus(view);
  useEffect(() => {
    if (view) document.getElementById("app")?.removeAttribute("aria-busy");
  }, [view]);
  if (!view) return <div className="sb-skeleton" aria-hidden="true"><i /><i /><i /><i /><i /></div>;
  const { header, workspace } = view;
  return (
    <main className="sb">
      <header className="sb-header">
        <span className="cm-brand-mark sb-mark" aria-hidden="true" />
        <h1>{header.title}</h1>
        <IconButton action={header.open} focus="header/open" />
        <Menu actions={header.menu} label={header.menuLabel} focus="header/menu" />
      </header>
      <section aria-labelledby="sb-workspace" className="sb-section">
        <div className="sb-head"><h2 id="sb-workspace">{workspace.title}</h2></div>
        <ul>{workspace.rows.map((r) => <Row key={r.id} row={r} />)}</ul>
      </section>
      <p className="sr-only" aria-live="polite" aria-atomic="true">{view.announcement}</p>
    </main>
  );
}
