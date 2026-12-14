import * as React from "react";
import type { NavItem, Shell } from "@/ui/presentation/blocks";
import { tr } from "@/lib/i18n";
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

/** A section link. The label truncates in the narrow rail, so a tooltip carries the full text, and only when it really was cut. */
function NavButton({ n }: { n: NavItem }) {
  const label = React.useRef<HTMLSpanElement>(null);
  const [open, setOpen] = React.useState(false);
  return (
    <li>
      <Tooltip open={open} onOpenChange={(o) => setOpen(o && label.current !== null && label.current.scrollWidth > label.current.clientWidth)}>
        <TooltipTrigger asChild>
          <button type="button" data-key={`nav:${n.route}`} aria-current={n.active ? "page" : undefined} onClick={() => press({ label: n.label, route: n.route })}
            className={cn("flex w-full items-center gap-2 rounded-md border border-transparent px-2 py-1 text-left hover:bg-accent", n.active && "bg-[var(--vscode-list-activeSelectionBackground)] text-[var(--vscode-list-activeSelectionForeground)]")}>
            <Codicon name={n.icon} />
            <span ref={label} className="min-w-0 flex-1 truncate">{n.label}</span>
            {n.badge ? <><span aria-hidden="true" className="rounded-full bg-[var(--vscode-badge-background)] px-1.5 text-xs text-[var(--vscode-badge-foreground)]">{n.badge}</span><span className="sr-only">{`, ${n.badgeLabel ?? String(n.badge)}`}</span></> : null}
          </button>
        </TooltipTrigger>
        <TooltipContent side="right" className="[overflow-wrap:anywhere]">{n.label}</TooltipContent>
      </Tooltip>
    </li>
  );
}

function CompactNav({ shell, route }: { shell: Shell; route: string }) {
  const value = route.startsWith("tools.") ? "tools.activity" : route;
  return (
    <div className="px-3 pb-2 @3xl/app:hidden">
      <Select value={value} onValueChange={(r) => { const n = shell.nav.flatMap((g) => g.items).find((x) => x.route === r); if (n) press({ label: n.label, route: n.route }); }}>
        <SelectTrigger className="w-full" aria-label={tr("Control Center sections")} data-key="nav-picker"><SelectValue /></SelectTrigger>
        <SelectContent>
          {shell.nav.map((g) => <SelectGroup key={g.label}><SelectLabel>{g.label}</SelectLabel>{g.items.map((n) => <SelectItem key={n.route} value={n.route}>{n.label}</SelectItem>)}</SelectGroup>)}
        </SelectContent>
      </Select>
    </div>
  );
}

export function App() {
  const snap = useSnapshot();
  const notice = useNotice();
  const title = React.useRef<HTMLHeadingElement>(null);
  const route = snap?.page.route;

  // The page's saved state is only the section; forms keep their own non-secret drafts (see forms/drafts.ts).
  React.useEffect(() => { if (route !== undefined) saveState({ ...(typeof loadState() === "object" && loadState() !== null ? (loadState() as object) : {}), route }); }, [route]);

  // After a navigation or a selection the focus moves to the new page title or the opened details, like the old page.
  React.useEffect(() => {
    const req = takeFocusRequest();
    if (req === undefined) return;
    const target = req === "detail" ? document.querySelector<HTMLElement>("[aria-label][data-detail] h3, [data-detail] h2, [data-detail] h3") : null;
    const el = target ?? title.current;
    if (el) { el.setAttribute("tabindex", "-1"); el.focus({ preventScroll: false }); }
  }, [snap]);

  if (!snap) {
    return (
      <div role="status" aria-busy="true" className="@container/app grid min-h-screen content-start gap-3 p-4">
        <p className="m-0 flex items-center gap-2"><Spinner />{tr("Loading…")}</p>
        <Skeleton aria-hidden="true" className="h-6 w-1/3 max-w-xs" />
        <Skeleton aria-hidden="true" className="h-16 w-full max-w-2xl" />
        <Skeleton aria-hidden="true" className="h-16 w-full max-w-2xl" />
      </div>
    );
  }
  const { shell, page } = snap;
  return (
    <TooltipProvider delayDuration={400}>
    <div className="@container/app min-h-screen">
      <FormsLifecycle />
      <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-3 py-2 @3xl/app:px-5">
        <p className="m-0 flex items-center gap-1.5 font-semibold"><Codicon name="plug" />CodeMCP</p>
        <ul aria-label={tr("Status")} className="m-0 flex list-none flex-wrap gap-1.5 p-0">
          {shell.chips.filter((c, i) => i < 2 || (i === 2 && c.tone === "warn")).map((c) => (
            <li key={c.label} className="max-w-full">
              <button type="button" data-key={`chip:${c.label}`} title={`${c.label}: ${c.status}`} onClick={() => press({ label: c.label, route: c.route })}
                className="inline-flex max-w-full items-center gap-1.5 rounded-full hover:brightness-110">
                <ToneStatus tone={c.tone} className="max-w-full text-sm"><Codicon name={c.icon} /> <span className="opacity-80">{c.label}</span> <span className="font-semibold [overflow-wrap:anywhere]">{c.status}</span></ToneStatus>
              </button>
            </li>
          ))}
        </ul>
      </header>
      <CompactNav shell={shell} route={page.route} />
      <div className="grid @3xl/app:grid-cols-[13rem_minmax(0,1fr)]">
        <nav aria-label={tr("Control Center sections")} className="hidden border-r p-3 @3xl/app:block">
          {shell.nav.map((g, i) => (
            <div key={g.label}>
              <p id={`nav-group-${i}`} className="mx-2 mt-4 mb-1 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">{g.label}</p>
              <ul aria-labelledby={`nav-group-${i}`} className="m-0 list-none p-0">{g.items.map((n) => <NavButton key={n.route} n={n} />)}</ul>
            </div>
          ))}
        </nav>
        <main id="main" aria-labelledby="page-title" className={cn("min-w-0 px-3 pt-2 pb-10 @3xl/app:px-6", `page-${page.route.replace(/\./g, "-")}`)}>
          <h1 id="page-title" ref={title} tabIndex={-1} className="my-3 text-2xl font-semibold outline-none [overflow-wrap:anywhere]">{page.title}</h1>
          <Blocks blocks={page.blocks} />
        </main>
      </div>
      <div role="status" aria-live="polite" className={cn("fixed right-3 bottom-3 left-3 z-50 max-w-md rounded-md border bg-popover px-3 py-2 shadow-md @3xl/app:left-auto", !notice && "sr-only", notice?.level === "error" && TONE_TEXT.error)}>{notice?.text}</div>
    </div>
    </TooltipProvider>
  );
}
