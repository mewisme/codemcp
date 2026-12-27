import * as React from "react";
import { createPortal } from "react-dom";
import type { Button } from "@/ui/presentation/actions";
import type { Block } from "@/ui/presentation/blocks";
import { ActionButton } from "@/components/app/action-button";
import { t } from "@/lib/i18n";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { useWidthBand } from "@/webview/control-center/tables/use-width-band";
import { SPLIT_MIN } from "@/webview/control-center/layout-widths";
import { initialView, pressRow, syncView, type SplitView } from "@/webview/control-center/split-state";

const MASTER_MIN = 260;
const DETAIL_MIN = 320;
const LIMITS = [SPLIT_MIN] as const;
/** Share (percent) the person gave the list of a master/detail page, kept across redraws. */
let masterShare = 40;
/** Per master/detail region: what was selected and whether it was expanded, kept across page changes. */
const kept = new Map<string, SplitView>();

interface Inline {
  expanded: boolean;
  attach: (slot: HTMLElement | null) => void;
}
const InlineContext = React.createContext<Inline | null>(null);

/**
 * For a list inside a {@link MasterDetail}: undefined when the details sit beside the list; otherwise whether this item is
 * expanded, and the `slot` to render right after it (only the selected, expanded item gets one).
 */
export function useInlineDetail(selected: boolean): { expanded: boolean; slot: React.ReactNode } | undefined {
  const inline = React.useContext(InlineContext);
  if (inline === null) return undefined;
  const expanded = selected && inline.expanded;
  return { expanded, slot: expanded ? <div ref={inline.attach} className="cc-split-inline" /> : null };
}

/**
 * A list beside its details. On a page narrower than {@link SPLIT_MIN} px the details expand right under the selected item
 * (one at a time, collapsible); wider, a resizable split. The list and the details stay mounted across both layouts: the
 * details live in one element that is moved between them, so typed text, open sections and focus survive a resize.
 *
 * With `back`, the narrow layout shows either the list or the chosen item's details, which start with that button.
 *
 * Items mark themselves with `data-selected` and their title button with `.cc-row-hit`; `rows` blocks already do.
 */
export function MasterDetail({ label, detailKey, reveal = 0, back, head, primary, detail }: {
  label: string;
  /** The explicit selection; undefined when the details only show a default (collapsed in the narrow layout). */
  detailKey?: string | undefined;
  reveal?: number | undefined;
  back?: Button | undefined;
  /** Controls of the details (tabs): above the whole split when wide, atop the details when expanded in the list. */
  head?: React.ReactNode;
  primary: React.ReactNode;
  detail: React.ReactNode | null;
}) {
  const section = React.useRef<HTMLElement>(null);
  // The rule is about the page's width, not what its padding leaves the split. Declared before the measuring effect.
  const page = React.useRef<HTMLElement>(null);
  React.useLayoutEffect(() => { page.current = section.current?.closest<HTMLElement>(".cc-content") ?? section.current; }, []);
  const wide = useWidthBand(page, LIMITS) === 1;
  const [view, setView] = React.useState(() => syncView(kept.get(label) ?? initialView(detailKey, reveal), detailKey, reveal));
  const next = syncView(view, detailKey, reveal);
  if (next !== view) setView(next);
  React.useEffect(() => { kept.set(label, next); }, [label, next]);

  const [host] = React.useState(() => {
    if (typeof document === "undefined") return undefined;
    const el = document.createElement("div");
    el.className = "cc-split-detail";
    el.dataset.detail = "";
    return el;
  });
  const attach = React.useCallback((slot: HTMLElement | null) => {
    if (slot !== null && host !== undefined && host.parentNode !== slot) slot.appendChild(host);
  }, [host]);

  // Moving the details between the layouts drops the focus inside them: note it before the commit, give it back after.
  const focused = React.useRef<HTMLElement | null>(null);
  const active = typeof document === "undefined" ? null : document.activeElement;
  if (active instanceof HTMLElement && host?.contains(active)) focused.current = active;
  // Choosing another row can fold details above it: keep the pressed row where it was on screen.
  const pressed = React.useRef<{ el: Element; top: number } | null>(null);
  React.useLayoutEffect(() => {
    const back = focused.current;
    focused.current = null;
    if (back?.isConnected && document.activeElement === document.body) back.focus({ preventScroll: true });
    const row = pressed.current;
    if (row === null || !row.el.isConnected || !row.el.hasAttribute("data-selected")) return;
    pressed.current = null;
    const moved = row.el.getBoundingClientRect().top - row.top;
    if (moved !== 0) window.scrollBy(0, moved);
  });

  const onPress = (e: React.MouseEvent): void => {
    const hit = (e.target as Element).closest(".cc-row-hit");
    const row = hit?.closest("li, [data-selected]");
    if (!row) return;
    const result = pressRow(next, row.hasAttribute("data-selected"));
    if (result.view !== next) setView(result.view);
    pressed.current = { el: row, top: row.getBoundingClientRect().top };
    if (!result.forward) { e.preventDefault(); e.stopPropagation(); }
  };

  const hasDetail = detail !== null;
  const beside = wide && hasDetail;
  /** The details are on screen instead of the list. */
  const instead = !wide && back !== undefined && hasDetail && detailKey !== undefined;
  // The element with the focus goes away with the list or with the details: hand it to the Back button, and back to the row.
  const shown = React.useRef<string | undefined>(undefined);
  React.useLayoutEffect(() => {
    const before = shown.current;
    shown.current = instead ? detailKey : undefined;
    const focused = document.activeElement;
    const lost = focused === null || focused === document.body || focused.closest("[hidden]") !== null;
    if (instead === (before !== undefined) || !lost) return;
    const to = instead ? section.current?.querySelector<HTMLElement>("[data-split-back] button") : [...section.current?.querySelectorAll<HTMLElement>("[data-id]") ?? []].find((e) => e.dataset["id"] === before)?.querySelector<HTMLElement>(".cc-row-hit");
    to?.focus();
  }, [instead, detailKey]);
  const inline = React.useMemo<Inline>(() => ({ expanded: next.open && hasDetail, attach }), [next.open, hasDetail, attach]);

  return (
    <section ref={section} aria-label={label} className="cc-split" data-mode={wide ? "wide" : "narrow"}>
      {wide ? head : null}
      <ResizablePanelGroup orientation="horizontal" style={{ overflow: "visible" }} onLayoutChanged={(layout) => { if (layout.detail !== undefined && layout.master !== undefined) masterShare = Math.round(layout.master); }}>
        {/* overflow stays visible so a sticky save bar inside the details still sticks to the page, not to the pane */}
        <ResizablePanel id="master" defaultSize={`${beside ? masterShare : 100}%`} {...(beside ? { minSize: MASTER_MIN, className: "pe-3" } : {})} style={{ overflow: "visible" }}>
          {instead ? <div data-split-back="" className="mb-2"><ActionButton b={back} /></div> : null}
          <div className="min-w-0" hidden={instead} onClickCapture={wide || back !== undefined ? undefined : onPress}>
            <InlineContext.Provider value={wide || back !== undefined ? null : inline}>{primary}</InlineContext.Provider>
          </div>
          {instead ? <div ref={attach} /> : null}
        </ResizablePanel>
        {beside ? (
          <>
            <ResizableHandle aria-label={t("web.legacy.control_center.resize_the_details_panel")} className="w-1 rounded bg-border hover:bg-ring focus-visible:bg-ring data-[separator=active]:bg-ring" />
            <ResizablePanel id="detail" defaultSize={`${100 - masterShare}%`} minSize={DETAIL_MIN} className="ps-3" style={{ overflow: "visible" }}>
              <div ref={attach} />
            </ResizablePanel>
          </>
        ) : null}
      </ResizablePanelGroup>
      {host !== undefined && hasDetail ? createPortal(<>{wide ? null : head}{detail}</>, host) : null}
    </section>
  );
}

/** The `split` block of a host page. */
export function SplitBlock({ b, render }: { b: Extract<Block, { t: "split" }>; render: (blocks: Block[]) => React.ReactNode }) {
  return (
    <MasterDetail
      label={b.label}
      detailKey={b.detailKey}
      reveal={b.reveal}
      back={b.back}
      {...(b.head ? { head: render(b.head) } : {})}
      primary={render(b.primary)}
      detail={b.detail.length > 0 ? render(b.detail) : null}
    />
  );
}
