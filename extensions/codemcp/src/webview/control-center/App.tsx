import * as React from "react";
import type { PageHead } from "@/ui/presentation/blocks";
import { t } from "@/lib/i18n";
import { useNotice, useSnapshot } from "@/lib/host-state";
import { cn } from "cn";
import { ActionGroup } from "@/components/app/action-button";
import { press, takeFocusRequest } from "@/components/app/press";
import { Icon } from "@/components/app/icon";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { TONE_TEXT } from "@/components/app/tone";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Blocks, StatusText } from "@/webview/control-center/blocks";
import { FindPage } from "@/webview/control-center/find-page";
import { Header } from "@/webview/control-center/header";
import { loadState, saveState } from "@/lib/bridge";
import { SaveSlot } from "@/webview/control-center/forms/save-slot";
import { OverflowMenu } from "@/webview/control-center/tab-bar";
import { PageDialog } from "@/webview/control-center/page-dialog";
import { useRowFocus, WantedRow } from "@/webview/control-center/row-focus";
import "@/theme/layout.css";

/** The page title with what belongs beside it (a state, a version, the page's own actions). */
function PageHeading({ title, head, titleRef, onSaveSlot }: { title: string; head: PageHead | undefined; titleRef: React.RefObject<HTMLHeadingElement | null>; onSaveSlot?: (e: HTMLElement | null) => void }) {
  return (
    <div className="cc-page-heading">
      <h1 id="page-title" ref={titleRef} tabIndex={-1} className="cc-page-title outline-none">{title}</h1>
      {head ? (
        <div className="cc-page-actions">
          {head.status ? <StatusText s={head.status} /> : null}
          {head.note ? <span className="cc-page-note">{head.note}</span> : null}
          {head.buttons?.length ? <ActionGroup items={head.buttons} /> : null}
          {head.menu ? <PageMenu menu={head.menu} /> : null}
          {head.more?.length ? <OverflowMenu items={head.more} label={t("web.tabs.more_actions", { section: title })} /> : null}
        </div>
      ) : null}
      {onSaveSlot ? <div ref={onSaveSlot} className="cc-page-save" /> : null}
    </div>
  );
}

function PageMenu({ menu }: { menu: NonNullable<PageHead["menu"]> }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" size="sm" variant="outline" className="gap-2" data-key={`menu:${menu.label}`}>{menu.label}<Icon name="chevron-down" /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {menu.items.map((b) => (
          <DropdownMenuItem key={`${b.action ?? b.route}:${b.target ?? ""}:${b.label}`} variant={b.danger === true ? "destructive" : "default"} disabled={b.disabledReason !== undefined} onSelect={() => press(b)}>
            {b.icon !== undefined ? <Icon name={b.icon} /> : null}
            <span className="grid min-w-0">
              <span>{b.label}</span>
              {b.disabledReason !== undefined ? <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{b.disabledReason}</span> : null}
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The host still owns every route and action; this only controls visual structure. */
export function App() {
  const snap = useSnapshot();
  const notice = useNotice();
  const title = React.useRef<HTMLHeadingElement>(null);
  const route = snap?.page.route;
  const shownRoute = React.useRef<string | undefined>(undefined);
  const [finding, setFinding] = React.useState(false);
  const [compact, setCompact] = React.useState(false);
  const [saveSlot, setSaveSlot] = React.useState<HTMLElement | null>(null);
  const searchRef = React.useRef<HTMLButtonElement>(null);
  const closeFind = React.useCallback(() => {
    setFinding(false);
    requestAnimationFrame(() => searchRef.current?.focus());
  }, []);
  // An entry of the index was chosen: the focus goes to the title of its page, also when that page was already the one behind it.
  const chosen = React.useRef(false);
  const leaveFind = React.useCallback(() => {
    chosen.current = true;
    setFinding(false);
  }, []);
  // Asking for a page (from a menu, the activity panel, a deep link or the command palette) leaves the index, also for the page already shown.
  React.useEffect(() => setFinding(false), [route, snap?.page.visit]);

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
    const picked = chosen.current;
    if (req !== undefined) chosen.current = false;
    if (req === undefined || (req === "title" && !changed && !picked)) return;
    const target = req === "detail"
      ? document.querySelector<HTMLElement>("[aria-label][data-detail] h3, [data-detail] h2, [data-detail] h3")
      : null;
    // If a details panel has not rendered yet, do not fall back to the top
    // heading: that would yank a scrolled master/detail view to the top.
    const el = req === "detail" ? target : title.current;
    if (el) { el.setAttribute("tabindex", "-1"); el.focus({ preventScroll: req === "detail" }); }
  }, [snap]);
  // After the title effect: a saved row is where the reader goes, not the page heading.
  useRowFocus(snap?.page.focus);

  if (!snap) {
    return (
      <div role="status" aria-busy="true" className="@container/app cc-shell grid min-h-screen content-start gap-4 p-5">
        <p className="m-0 flex items-center gap-2 text-sm"><Spinner />{t("web.control_center.loading")}</p>
        <Skeleton aria-hidden="true" className="h-7 w-48 max-w-full" />
        <Skeleton aria-hidden="true" className="h-24 w-full" />
        <Skeleton aria-hidden="true" className="h-24 w-full" />
      </div>
    );
  }

  const { shell, page } = snap;
  // The tab of one item (a tool call): the page alone, with nothing of the Control Center around it.
  if (shell.detail === true) {
    return (
      <TooltipProvider delayDuration={400}>
        <div className="@container/app cc-shell" data-layout="page">
          <PageDialog />
          <main id="main" aria-labelledby="page-title" className={cn("cc-content", `page-${page.route.replace(/\./g, "-")}`)}>
            <div className="cc-content-inner">
              <PageHeading title={page.title} head={page.head} titleRef={title} />
              <Blocks key={page.route} blocks={page.blocks} />
            </div>
          </main>
          <div role="status" aria-live="polite" className={cn("cc-toast", !notice && "sr-only", notice?.level === "error" && TONE_TEXT.error)}>
            {notice?.text}
          </div>
        </div>
      </TooltipProvider>
    );
  }

  return (
    <TooltipProvider delayDuration={400}>
      <div className="@container/app cc-shell" data-layout="page" data-compact={compact ? "true" : undefined}>
        <PageDialog />
        <Header shell={shell} route={page.route} title={page.title} finding={finding} searchRef={searchRef} onCompact={setCompact} onFind={() => (finding ? closeFind() : setFinding(true))} />
        <main id="main" aria-labelledby="page-title"
          className={cn("cc-content", `page-${page.route.replace(/\./g, "-")}`)}>
          <div className="cc-content-inner">
            {finding ? <FindPage nav={shell.nav} find={shell.find} onClose={closeFind} onChoose={leaveFind} compact={compact} /> : null}
            <div className="contents" hidden={finding}>
              <PageHeading title={page.title} head={page.head} titleRef={title} onSaveSlot={setSaveSlot} />
              <SaveSlot.Provider value={saveSlot}><WantedRow.Provider value={page.focus}><Blocks key={page.route} blocks={page.blocks} /></WantedRow.Provider></SaveSlot.Provider>
            </div>
          </div>
        </main>

        <div role="status" aria-live="polite" className={cn("cc-toast", !notice && "sr-only", notice?.level === "error" && TONE_TEXT.error)}>
          {notice?.text}
        </div>
      </div>
    </TooltipProvider>
  );
}
