import { RefreshCw } from "lucide-react"

import {
  DesktopPageActionButton,
  DesktopPageActionTooltip,
  DesktopPageHeaderActions,
} from "../shell/page-header-actions"
import { useStatusToast } from "../shell/use-status-toast"
import { CatalogBrowsePanel } from "./catalog-browse-panel"
import type { DesktopCatalogScope } from "./catalog-model"
import { useCatalogBrowser } from "./catalog-state"

export function DesktopOperationBrowser({
  targetId,
  connected,
  generation,
  runId,
  initialScope = "Workspaces",
}: {
  targetId: string
  connected: boolean
  generation?: number
  runId?: string
  initialScope?: DesktopCatalogScope
}) {
  const controller = useCatalogBrowser({
    targetId,
    connected,
    generation,
    runId,
    initialScope,
  })
  const { loading, error, setRevision } = controller
  useStatusToast({ id: "desktop-advanced-catalog-error", message: error })
  return (
    <section
      aria-label="Desktop advanced operations"
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-4"
    >
      <DesktopPageHeaderActions>
        <DesktopPageActionTooltip label="Refresh operations">
          <DesktopPageActionButton
            size="icon-sm"
            variant="outline"
            aria-label="Refresh operations"
            disabled={!connected || loading}
            onClick={() => setRevision((value) => value + 1)}
          >
            <RefreshCw />
          </DesktopPageActionButton>
        </DesktopPageActionTooltip>
      </DesktopPageHeaderActions>
      <CatalogBrowsePanel controller={controller} />
    </section>
  )
}
