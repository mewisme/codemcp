import * as React from "react";
import type { Block } from "@/ui/presentation/blocks";
import { t } from "@/lib/i18n";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { useWidthBand } from "@/webview/control-center/tables/use-width-band";

const MASTER_MIN = 260;
const DETAIL_MIN = 280;
/** The container width (px) from which both panes fit side by side: 48rem. Narrower, they stack and nothing is resizable. */
const SIDE_BY_SIDE = [768] as const;
/** Share (percent) the person gave the list of a master/detail page, kept across redraws. */
let masterShare = 40;

/**
 * A list beside its details with a resizable handle between them (drag it, or focus it and use the arrow keys, Home and End).
 * When the *container* is narrower than both panes need, the panes stack: the layout follows the Webview's own width.
 */
export function SplitBlock({ b, render }: { b: Extract<Block, { t: "split" }>; render: (blocks: Block[]) => React.ReactNode }) {
  const section = React.useRef<HTMLElement>(null);
  const wide = useWidthBand(section, SIDE_BY_SIDE) === 1;
  return (
    <section ref={section} aria-label={b.label} className="cc-split">
      {wide ? (
        <ResizablePanelGroup
          orientation="horizontal"
          defaultLayout={{ master: masterShare, detail: 100 - masterShare }}
          onLayoutChanged={(layout) => { const m = layout.master; if (m !== undefined) masterShare = Math.round(m); }}
        >
          {/* overflow stays visible so a sticky save bar inside the details still sticks to the page, not to the pane */}
          <ResizablePanel id="master" minSize={MASTER_MIN} className="pe-3" style={{ overflow: "visible" }}>{render(b.primary)}</ResizablePanel>
          <ResizableHandle aria-label={t("web.legacy.control_center.resize_the_details_panel")} className="w-1 rounded bg-border hover:bg-ring focus-visible:bg-ring data-[separator=active]:bg-ring" />
          <ResizablePanel id="detail" minSize={DETAIL_MIN} className="ps-3" style={{ overflow: "visible" }}>{render(b.detail)}</ResizablePanel>
        </ResizablePanelGroup>
      ) : (
        <div className="grid gap-3">
          <div className="min-w-0">{render(b.primary)}</div>
          <div className="min-w-0">{render(b.detail)}</div>
        </div>
      )}
    </section>
  );
}