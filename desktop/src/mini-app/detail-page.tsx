import { ArrowLeftIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import type { ExecutionFeedEvent } from "@/lib/api-types"

import { DetailBody } from "./details"
import { detailDescription, detailTitle, resolveSelected } from "./selectors"
import { telegramNativeControls } from "./telegram"
import type { SelectedItem } from "./types"

export function MiniAppDetailPage({
  selected,
  detail,
  executionEvents,
  nativeControls,
  onClose,
}: {
  selected: SelectedItem
  detail: ReturnType<typeof resolveSelected> | null
  executionEvents: ExecutionFeedEvent[]
  nativeControls: ReturnType<typeof telegramNativeControls>
  onClose: () => void
}) {
  return (
    <main
      data-mini-app-detail-page
      className="mx-auto flex h-[var(--tg-viewport-height,100dvh)] min-h-0 w-full max-w-6xl flex-col overflow-hidden bg-background text-foreground"
      style={{
        paddingTop: "max(8px, var(--tg-content-safe-area-inset-top, 0px))",
        paddingRight: "max(12px, var(--tg-content-safe-area-inset-right, 0px))",
        paddingBottom:
          "max(8px, var(--tg-content-safe-area-inset-bottom, 0px))",
        paddingLeft: "max(12px, var(--tg-content-safe-area-inset-left, 0px))",
      }}
    >
      <header className="flex min-w-0 shrink-0 items-start gap-2 border-b pb-3">
        {!nativeControls.backButton ? (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Back to activity"
            onClick={onClose}
          >
            <ArrowLeftIcon />
          </Button>
        ) : null}
        <div className="min-w-0 flex-1">
          <div className="text-base font-semibold break-words">
            {detailTitle(detail, selected)}
          </div>
          {detailDescription(detail, selected) ? (
            <div className="mt-0.5 text-xs break-words text-muted-foreground">
              {detailDescription(detail, selected)}
            </div>
          ) : null}
        </div>
      </header>
      <div className="min-h-0 flex-1 pt-2">
        <DetailBody
          key={selected.key}
          selected={selected}
          detail={detail}
          executionEvents={executionEvents}
          fill
        />
      </div>
    </main>
  )
}
