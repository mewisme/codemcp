import { lazy, Suspense, type ReactNode } from "react"
import { Navigate, Route, Routes, useLocation } from "react-router-dom"
import { Skeleton } from "@/components/ui/skeleton"
import type { RuntimeClient } from "@/lib/runtime-client"
import { DesktopConnectionsPage, DesktopHomePage } from "../home"
import type { DesktopLayoutState } from "../layout-state"
import type { DesktopConnectionSnapshot } from "../native/runtime"
import type { useDesktopRuntimeShell } from "../runtime-shell"

// Operator screens are substantial and are not required to paint Home. Keep
// their own async bundles so startup only loads the active Desktop area.
const DesktopActivityPage = lazy(() =>
  import("../operator/activity").then((module) => ({
    default: module.DesktopActivityRoute,
  }))
)
const DesktopWorkspacesPage = lazy(() =>
  import("../workspace-management").then((module) => ({
    default: module.DesktopWorkspaceManagement,
  }))
)
const DesktopAgentsPage = lazy(() =>
  import("../operator/agents").then((module) => ({
    default: module.DesktopAgentsPage,
  }))
)
const DesktopApprovalsPage = lazy(() =>
  import("../operator/approvals").then((module) => ({
    default: module.DesktopApprovalsPage,
  }))
)
const DesktopRuntimeOperatorPage = lazy(() =>
  import("../operator/runtime").then((module) => ({
    default: module.DesktopRuntimeOperatorPage,
  }))
)
const DesktopOperationBrowser = lazy(() =>
  import("../operator/catalog").then((module) => ({
    default: module.DesktopOperationBrowser,
  }))
)
const DesktopOpenAIWorkspace = lazy(() =>
  import("../openai-workspace").then((module) => ({
    default: module.DesktopOpenAIWorkspace,
  }))
)

type DesktopShellRoutesProps = {
  activePath: string
  layout: DesktopLayoutState
  updateLayout: (patch: Partial<DesktopLayoutState>) => void
  runtime: ReturnType<typeof useDesktopRuntimeShell>
  boundRuntimeClient: RuntimeClient
  operatorTarget: string
  operatorConnection: DesktopConnectionSnapshot
  webviewObscured: boolean
  overlayReady: boolean
  onWorkspaceMenuOpenChange: (open: boolean) => void
  settingsPage: ReactNode
}

export function DesktopShellRoutes({
  activePath,
  layout,
  updateLayout,
  runtime,
  boundRuntimeClient,
  operatorTarget,
  operatorConnection,
  webviewObscured,
  overlayReady,
  onWorkspaceMenuOpenChange: setWorkspaceMenuOpen,
  settingsPage,
}: DesktopShellRoutesProps) {
  const location = useLocation()
  const deepLinkParams = new URLSearchParams(location.search)
  const deepLinkWorkspace = deepLinkParams.get("workspace_id") ?? undefined
  const deepLinkResource = deepLinkParams.get("resource_id") ?? undefined
  const operatorKey = [
    operatorTarget,
    operatorConnection.run_id,
    runtime.snapshot?.switch_generation,
  ].join(":")

  return (
    <Suspense
      key={activePath}
      fallback={
        <div
          role="status"
          aria-label="Loading Desktop area"
          className="flex flex-col gap-3"
        >
          <Skeleton className="h-10 w-2/5" />
          <Skeleton className="h-36 w-full" />
          <Skeleton className="h-44 w-full" />
        </div>
      }
    >
      <Routes>
        <Route path="/" element={<Navigate replace to={layout.route} />} />
        <Route
          path="/home"
          element={
            <DesktopHomePage
              key={operatorKey}
              runtimeClient={boundRuntimeClient}
              phase={runtime.phase}
              activeTarget={runtime.activeTarget}
              generation={runtime.snapshot?.switch_generation}
              runId={operatorConnection.run_id ?? undefined}
            />
          }
        />
        <Route
          path="/openai"
          element={
            <DesktopOpenAIWorkspace
              phase={runtime.phase}
              targetId={runtime.activeTarget?.target_id ?? ""}
              panels={layout.openaiPanels}
              collapsed={layout.openaiCollapsed}
              obscured={webviewObscured}
              menuPresentationReady={overlayReady}
              onMenuOpenChange={setWorkspaceMenuOpen}
              onPanelsChange={(openaiPanels) => updateLayout({ openaiPanels })}
              onCollapsedChange={(openaiCollapsed) =>
                updateLayout({ openaiCollapsed })
              }
            />
          }
        />
        <Route
          path="/workspaces/*"
          element={
            <DesktopWorkspacesPage
              key={operatorKey}
              phase={runtime.phase}
              binding={{
                targetId: operatorTarget,
                generation: runtime.snapshot?.switch_generation,
                runId: operatorConnection.run_id ?? undefined,
              }}
            />
          }
        />
        <Route
          path="/agents"
          element={
            <DesktopAgentsPage
              key={operatorKey}
              targetId={operatorTarget}
              workspaceId={deepLinkWorkspace}
              focusId={deepLinkResource}
              generation={runtime.snapshot?.switch_generation}
              runId={operatorConnection.run_id ?? undefined}
              connected={runtime.phase === "connected"}
            />
          }
        />
        <Route
          path="/connections"
          element={
            <DesktopConnectionsPage
              key={operatorKey}
              runtimeClient={boundRuntimeClient}
              phase={runtime.phase}
            />
          }
        />
        <Route
          path="/activity/*"
          element={
            <DesktopActivityPage
              key={operatorKey}
              targetId={operatorTarget}
              workspaceId={deepLinkWorkspace}
              switchGeneration={runtime.snapshot?.switch_generation}
              connection={operatorConnection}
            />
          }
        />
        <Route
          path="/approvals"
          element={
            <DesktopApprovalsPage
              key={operatorKey}
              targetId={operatorTarget}
              workspaceId={deepLinkWorkspace}
              focusId={deepLinkResource}
              connected={runtime.phase === "connected"}
              generation={runtime.snapshot?.switch_generation}
              runId={operatorConnection.run_id ?? undefined}
              switchGeneration={runtime.snapshot?.switch_generation ?? 0}
            />
          }
        />
        <Route
          path="/runtime"
          element={
            <DesktopRuntimeOperatorPage
              target={runtime.activeTarget}
              phase={runtime.phase}
              onRefresh={runtime.refresh}
              generation={runtime.snapshot?.switch_generation}
              runId={operatorConnection.run_id ?? undefined}
            />
          }
        />
        <Route
          path="/advanced"
          element={
            <DesktopOperationBrowser
              key={operatorKey}
              targetId={operatorTarget}
              generation={runtime.snapshot?.switch_generation}
              runId={operatorConnection.run_id ?? undefined}
              connected={runtime.phase === "connected"}
            />
          }
        />
        <Route path="/settings" element={settingsPage} />
        <Route path="*" element={<Navigate replace to="/home" />} />
      </Routes>
    </Suspense>
  )
}
