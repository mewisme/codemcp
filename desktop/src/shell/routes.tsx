import { lazy, type ReactNode, Suspense } from "react"
import { Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom"

import { Skeleton } from "@/components/ui/skeleton"
import type { RuntimeClient } from "@/lib/runtime-client"
import type { DesktopRuntimeBinding } from "@/runtime/runtime-client"
import type { useDesktopRuntimeShell } from "@/runtime/runtime-shell"
import type { DesktopSetupClient } from "@/setup/client"

import { DesktopConnectionsPage, DesktopHomePage } from "../home"
import type { DesktopConnectionSnapshot } from "../native/runtime"
import type { DesktopLayoutState } from "./layout-state"

// Operator screens are substantial and are not required to paint Home. Keep
// their own async bundles so startup only loads the active Desktop area.
const DesktopActivityPage = lazy(() =>
  import("../operator/activity/route").then((module) => ({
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
const DesktopSetupWizard = lazy(() =>
  import("../setup/wizard").then((module) => ({ default: module.DesktopSetupWizard }))
)
const DesktopOperationBrowser = lazy(() =>
  import("../operator/catalog").then((module) => ({
    default: module.DesktopOperationBrowser,
  }))
)
const DesktopPromptManager = lazy(() =>
  import("../operator/prompt-manager/page").then((module) => ({
    default: module.DesktopPromptResourcesPage,
  }))
)
const DesktopLLMPage = lazy(() =>
  import("../operator/llm").then((module) => ({
    default: module.DesktopLLMPage,
  }))
)
const DesktopUpstreamPage = lazy(() =>
  import("../operator/upstream").then((module) => ({
    default: module.DesktopUpstreamPage,
  }))
)
const DesktopIntegrationsPage = lazy(() =>
  import("../operator/integrations").then((module) => ({
    default: module.DesktopIntegrationsPage,
  }))
)
const DesktopOpenAIAdminPage = lazy(() =>
  import("../operator/openai-admin").then((module) => ({
    default: module.DesktopOpenAIAdminPage,
  }))
)
const DesktopOpenAIWorkspace = lazy(() =>
  import("../openai/workspace").then((module) => ({
    default: module.DesktopOpenAIWorkspace,
  }))
)

type DesktopShellRoutesProps = {
  activePath: string
  layout: DesktopLayoutState
  updateLayout: (patch: Partial<DesktopLayoutState>) => void
  runtime: ReturnType<typeof useDesktopRuntimeShell>
  boundRuntimeClient: RuntimeClient
  session: DesktopRuntimeBinding | null
  operatorConnection: DesktopConnectionSnapshot
  webviewObscured: boolean
  overlayReady: boolean
  developerModeEnabled: boolean
  onWorkspaceMenuOpenChange: (open: boolean) => void
  settingsPage: ReactNode
  setupClient: DesktopSetupClient
  onSelectRuntimeTarget: (targetId: string) => Promise<boolean>
}

export function DesktopShellRoutes({
  activePath,
  layout,
  updateLayout,
  runtime,
  boundRuntimeClient,
  session,
  operatorConnection,
  webviewObscured,
  overlayReady,
  developerModeEnabled,
  onWorkspaceMenuOpenChange: setWorkspaceMenuOpen,
  settingsPage,
  setupClient,
  onSelectRuntimeTarget,
}: DesktopShellRoutesProps) {
  const location = useLocation()
  const navigate = useNavigate()
  const closeSetup = () => navigate("/runtime?section=configuration", { replace: true })
  const deepLinkParams = new URLSearchParams(location.search)
  const deepLinkWorkspace = deepLinkParams.get("workspace_id") ?? undefined
  const deepLinkResource = deepLinkParams.get("resource_id") ?? undefined
  const operatorTarget = session?.targetId ?? ""
  const authorizedOperatorLink = Boolean(
    runtime.phase === "connected" &&
      session?.targetId &&
      session.runId &&
      typeof session.generation === "number" &&
      Number.isSafeInteger(session.generation) &&
      session.generation >= 0 &&
      runtime.activeTarget?.target_id === session.targetId
  )
  const operatorKey = [
    operatorTarget,
    session?.runId,
    session?.generation,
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
              generation={session?.generation}
              runId={session?.runId}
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
                generation: session?.generation,
                runId: session?.runId,
              }}
            />
          }
        />
        <Route
          path="/agents/*"
          element={
            <DesktopAgentsPage
              key={operatorKey}
              targetId={operatorTarget}
              workspaceId={authorizedOperatorLink ? deepLinkWorkspace : undefined}
              focusId={authorizedOperatorLink ? deepLinkResource : undefined}
              generation={session?.generation}
              runId={session?.runId}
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
              targetId={authorizedOperatorLink ? operatorTarget : ""}
              generation={authorizedOperatorLink ? session?.generation : undefined}
              runId={authorizedOperatorLink ? session?.runId : undefined}
            />
          }
        />
        <Route
          path="/activity/*"
          element={
            <DesktopActivityPage
              key={operatorKey}
              targetId={operatorTarget}
              workspaceId={authorizedOperatorLink ? deepLinkWorkspace : undefined}
              switchGeneration={session?.generation}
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
              workspaceId={authorizedOperatorLink ? deepLinkWorkspace : undefined}
              focusId={authorizedOperatorLink ? deepLinkResource : undefined}
              connected={runtime.phase === "connected"}
              generation={session?.generation}
              runId={session?.runId}
              switchGeneration={session?.generation ?? 0}
            />
          }
        />
        <Route
          path="/runtime/setup"
          element={<DesktopSetupWizard client={setupClient} mode="review" onClose={closeSetup} onComplete={closeSetup} />}
        />
        <Route
          path="/runtime/*"
          element={
            <DesktopRuntimeOperatorPage
              setupClient={setupClient}
              session={session}
              connection={operatorConnection}
              initialSection={
                new URLSearchParams(location.search).get("section") ??
                location.pathname.match(/^\/runtime\/([^/]+)/)?.[1]
              }
              onSelectRuntimeTarget={onSelectRuntimeTarget}
              onOpenSetupWizard={() => navigate("/runtime/setup")}
              target={runtime.activeTarget}
              phase={runtime.phase}
              onRefresh={runtime.refresh}
              generation={session?.generation}
              runId={session?.runId}
            />
          }
        />
        <Route
          path="/advanced"
          element={
            developerModeEnabled ? (
              <DesktopOperationBrowser
                key={operatorKey}
                targetId={operatorTarget}
                generation={session?.generation}
                runId={session?.runId}
                connected={runtime.phase === "connected"}
              />
            ) : (
              <Navigate replace to="/runtime" />
            )
          }
        />
        <Route
          path="/diagnostics/*"
          element={
            <Navigate
              replace
              to={{ pathname: "/advanced", search: location.search }}
            />
          }
        />
        <Route
          path="/prompts/*"
          element={
            <DesktopPromptManager
              key={operatorKey}
              binding={{
                targetId: operatorTarget,
                generation: session?.generation,
                runId: session?.runId,
                connected: runtime.phase === "connected",
              }}
            />
          }
        />
        <Route
          path="/llm"
          element={
            <DesktopLLMPage
              key={operatorKey}
              binding={{
                targetId: operatorTarget,
                generation: session?.generation,
                runId: session?.runId,
                connected: runtime.phase === "connected",
              }}
            />
          }
        />
        <Route
          path="/upstream"
          element={
            <DesktopUpstreamPage
              key={operatorKey}
              binding={{
                targetId: operatorTarget,
                generation: session?.generation,
                runId: session?.runId,
                connected: runtime.phase === "connected",
              }}
            />
          }
        />
        <Route
          path="/integrations"
          element={
            <DesktopIntegrationsPage
              key={operatorKey}
              binding={{
                targetId: operatorTarget,
                generation: session?.generation,
                runId: session?.runId,
                connected: runtime.phase === "connected",
              }}
            />
          }
        />
        <Route
          path="/openai-admin"
          element={
            <DesktopOpenAIAdminPage
              key={operatorKey}
              binding={{
                targetId: operatorTarget,
                generation: session?.generation,
                runId: session?.runId,
                connected: runtime.phase === "connected",
              }}
            />
          }
        />
        <Route path="/settings/*" element={settingsPage} />
        <Route path="*" element={<Navigate replace to="/home" />} />
      </Routes>
    </Suspense>
  )
}
