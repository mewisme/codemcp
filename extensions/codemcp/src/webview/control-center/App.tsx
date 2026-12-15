import * as React from "react";
import type { NavItem, Shell } from "@/ui/presentation/blocks";
import { t } from "@/lib/i18n";
import { useNotice, useSnapshot } from "@/lib/host-state";
import { cn } from "cn";
import { Codicon } from "@/components/app/codicon";
import { press, takeFocusRequest } from "@/components/app/press";
import { TONE_TEXT } from "@/components/app/tone";
import { ToneStatus } from "@/components/app/tone-status";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Blocks } from "@/webview/control-center/blocks";
import { loadState, saveState } from "@/lib/bridge";
import { FormsLifecycle } from "@/webview/control-center/forms/lifecycle";
import { PageDialog } from "@/webview/control-center/page-dialog";

/** Compact navigation keeps the whole label available to the user through a Radix tooltip. */
function NavButton({ n }: { n: NavItem }) {
  const label = React.useRef<HTMLSpanElement>(null);
  const [open, setOpen] = React.useState(false);
  return (
    <li>
      <Tooltip open={open} onOpenChange={(o) => setOpen(o && label.current !== null && label.current.scrollWidth > label.current.clientWidth)}>
        <TooltipTrigger asChild>
          <button type="button" data-key={`nav:${n.route}`} aria-current={n.active ? "page" : undefined}
            onClick={() => press({ label: n.label, route: n.route })} className="cc-nav-link">
            <Codicon name={n.icon} />
            <span ref={label} className="min-w-0 flex-1 truncate">{n.label}</span>
            {n.badge ? <><span aria-hidden="true" className="cc-nav-count">{n.badge}</span><span className="sr-only">{`, ${n.badgeLabel ?? String(n.badge)}`}</span></> : null}
          </button>
        </TooltipTrigger>
        <TooltipContent side="right" className="[overflow-wrap:anywhere]">{n.label}</TooltipContent>
      </Tooltip>
    </li>
  );
}

/** A real container-responsive route picker, independent of the monitor's viewport. */
function CompactNav({ shell, route }: { shell: Shell; route: string }) {
  const value = route.startsWith("tools.") ? "tools.activity" : route;
  return (
    <div className="cc-compact-nav">
      <Select value={value} onValueChange={(r) => {
        const n = shell.nav.flatMap((g) => g.items).find((x) => x.route === r);
        if (n) press({ label: n.label, route: n.route });
      }}>
        <SelectTrigger className="w-full" aria-label={t("web.common.control_center_sections")} data-key="nav-picker"><SelectValue /></SelectTrigger>
        <SelectContent>
          {shell.nav.map((g) => (
            <SelectGroup key={g.label}>
              <SelectLabel>{g.label}</SelectLabel>
              {g.items.map((n) => <SelectItem key={n.route} value={n.route}>{n.label}</SelectItem>)}
            </SelectGroup>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** The host still owns every route and action; this only controls visual structure. */
export function App() {
  const snap = useSnapshot();
  const notice = useNotice();
  const title = React.useRef<HTMLHeadingElement>(null);
  const route = snap?.page.route;
  const shownRoute = React.useRef<string | undefined>(undefined);

  React.useEffect(() => {
    if (route === undefined) return;
    const previous = loadState();
    saveState({ ...(typeof previous === "object" && previous !== null ? previous as object : {}), route });
  }, [route]);

  React.useEffect(() => {
    const req = takeFocusRequest();
    // Moving focus to the page title scrolls to the top. That is right when another page opens, wrong for an action
    // (toggle, save, refresh, row button) that keeps the same page: the reader stays where they are.
    const changed = shownRoute.current !== route;
    if (snap) shownRoute.current = route;
    if (req === undefined || (req === "title" && !changed)) return;
    const target = req === "detail"
      ? document.querySelector<HTMLElement>("[aria-label][data-detail] h3, [data-detail] h2, [data-detail] h3")
      : null;
    // If a details panel has not rendered yet, do not fall back to the top
    // heading: that would yank a scrolled master/detail view to the top.
    const el = req === "detail" ? target : title.current;
    if (el) { el.setAttribute("tabindex", "-1"); el.focus({ preventScroll: req === "detail" }); }
  }, [snap]);

  if (!snap) {
    return (
      <div role="status" aria-busy="true" className="@container/app cc-shell grid min-h-screen content-start gap-4 p-5">
        <p className="m-0 flex items-center gap-2 text-sm"><Spinner />{t("web.evilcharts.recharts_chart.loading")}</p>
        <Skeleton aria-hidden="true" className="h-7 w-48 max-w-full" />
        <Skeleton aria-hidden="true" className="h-24 w-full max-w-3xl" />
        <Skeleton aria-hidden="true" className="h-24 w-full max-w-3xl" />
      </div>
    );
  }

  const { shell, page } = snap;
  // The tab of one item (a managed agent, a tool call): the page alone, with nothing of the Control Center around it.
  if (shell.detail === true) {
    return (
      <TooltipProvider delayDuration={400}>
        <div className="@container/app cc-shell">
          <FormsLifecycle />
          <PageDialog />
          <main id="main" aria-labelledby="page-title" className={cn("cc-content", `page-${page.route.replace(/\./g, "-")}`)}>
            <div className="cc-content-inner">
              <div className="cc-page-heading">
                <h1 id="page-title" ref={title} tabIndex={-1} className="cc-page-title outline-none">{page.title}</h1>
              </div>
              <Blocks blocks={page.blocks} />
            </div>
          </main>
          <div role="status" aria-live="polite" className={cn("cc-toast", !notice && "sr-only", notice?.level === "error" && TONE_TEXT.error)}>
            {notice?.text}
          </div>
        </div>
      </TooltipProvider>
    );
  }

  const currentGroup = shell.nav.find((g) => g.items.some((n) => n.active));

  return (
    <TooltipProvider delayDuration={400}>
      <div className="@container/app cc-shell">
        <PageDialog />
        <FormsLifecycle />
        <header className="cc-topbar">
          <div className="cc-brand">
            <span aria-hidden="true" className="cc-brand-mark"><Codicon name="symbol-method" /></span>
            <span className="cc-brand-title">CodeMCP</span>
          </div>
          <ul aria-label={t("web.legacy.control_center.status")} className="cc-header-status">
            {shell.chips.filter((c, i) => i < 2 || (i === 2 && c.tone === "warn")).map((c) => (
              <li key={c.label} className="min-w-0 max-w-full">
                <button type="button" data-key={`chip:${c.label}`} title={`${c.label}: ${c.status}`}
                  onClick={() => press({ label: c.label, route: c.route })} className="cc-header-chip">
                  <ToneStatus tone={c.tone} className="max-w-full">
                    <span className="opacity-80">{c.label}</span>
                    <span className="font-semibold [overflow-wrap:anywhere]">{c.status}</span>
                  </ToneStatus>
                </button>
              </li>
            ))}
          </ul>
        </header>

        <CompactNav shell={shell} route={page.route} />
        <div className="cc-body">
          <nav aria-label={t("web.common.control_center_sections")} className="cc-sidebar">
            <div className="cc-sidebar-inner">
              {shell.nav.map((g, i) => (
                <section key={g.label} aria-labelledby={`nav-group-${i}`}>
                  <h2 id={`nav-group-${i}`} className="cc-nav-group-title">{g.label}</h2>
                  <ul aria-labelledby={`nav-group-${i}`} className="m-0 grid list-none gap-0.5 p-0">
                    {g.items.map((n) => <NavButton key={n.route} n={n} />)}
                  </ul>
                </section>
              ))}
            </div>
          </nav>

          <main id="main" aria-labelledby="page-title"
            className={cn("cc-content", `page-${page.route.replace(/\./g, "-")}`)}>
            <div className="cc-content-inner">
              <div className="cc-page-heading">
                <div className="cc-breadcrumb" aria-hidden="true">
                  <span>CodeMCP</span>
                  {currentGroup ? <><span className="cc-breadcrumb-sep">/</span><span>{currentGroup.label}</span></> : null}
                </div>
                <h1 id="page-title" ref={title} tabIndex={-1} className="cc-page-title outline-none">{page.title}</h1>
              </div>
              <Blocks blocks={page.blocks} />
            </div>
          </main>
        </div>

        <div role="status" aria-live="polite" className={cn("cc-toast", !notice && "sr-only", notice?.level === "error" && TONE_TEXT.error)}>
          {notice?.text}
        </div>
      </div>
    </TooltipProvider>
  );
}
