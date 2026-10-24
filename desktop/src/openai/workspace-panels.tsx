import { Bot, CircleCheck, Square } from "lucide-react"
import {
  type Dispatch,
  type SetStateAction,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react"
import type { GroupImperativeHandle } from "react-resizable-panels"

import { SemanticStatusBadge } from "@/components/display/semantic-status-badge"
import { StatusBadge } from "@/components/display/status-badge"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable"
import type { DesktopAgentSurface, DesktopChatGPTStatus } from "@/native"

import { OpenAIAgentTabs } from "./agent-tabs"
import { NativeSurfaceRegion } from "./native-surface-region"
import {
  commitOpenAIUserPanelLayout,
  constrainOpenAIExpandedPanels,
  MAX_OPENAI_FANOUT_PERCENT,
  MIN_OPENAI_PRIMARY_PERCENT,
} from "./openai-panel-layout"
import { isExecutingOpenAIAgent } from "./openai-projection"
import { ReleasedAgentInspect } from "./released-agent-inspect"
import type { useOpenAIAgents } from "./use-openai-agents"
import { isClosableAgent } from "./use-openai-agents"

type Props = {
  targetId: string
  connectionGeneration?: number
  runId?: string
  synchronized: boolean
  panels: Record<string, number>
  collapsed: boolean
  obscured: boolean
  menuPresentationReady: boolean
  onPanelsChange: (value: Record<string, number>) => void
  onCollapsedChange: (value: boolean) => void
  agents: ReturnType<typeof useOpenAIAgents>
  chatGPTStatus: DesktopChatGPTStatus | null
  verifiedSurfaceReady: boolean
  primary?: DesktopAgentSurface
  connected: boolean
  primaryRevealNonce: number
  menuOccluded: boolean
  resizePhase: "idle" | "dragging" | "settling"
  beginResize: () => void
  endResize: () => void
  nativeSurfaceReady: (surfaceId: string) => void
  tabMenuOpen: boolean
  setTabMenuOpen: Dispatch<SetStateAction<boolean>>
  setOverflowMenuOpen: Dispatch<SetStateAction<boolean>>
}

export function OpenAIWorkspacePanels({
  targetId,
  connectionGeneration,
  runId,
  synchronized,
  panels,
  collapsed,
  obscured,
  menuPresentationReady,
  onPanelsChange,
  onCollapsedChange,
  agents,
  chatGPTStatus,
  verifiedSurfaceReady,
  primary,
  connected,
  primaryRevealNonce,
  menuOccluded,
  resizePhase,
  beginResize,
  endResize,
  nativeSurfaceReady,
  tabMenuOpen,
  setTabMenuOpen,
  setOverflowMenuOpen,
}: Props) {
  const {
    children,
    current,
    terminalTabs,
    setDismissedTabs,
    cancelling,
    cancelAgent,
  } = agents
  const fanoutVisible = connected && !collapsed
  const initialPanels = collapsed
    ? { primary: 100, fanout: 0 }
    : constrainOpenAIExpandedPanels(panels)
  const panelGroupRef = useRef<GroupImperativeHandle | null>(null)
  const expandedPanelsRef = useRef(constrainOpenAIExpandedPanels(panels))
  useLayoutEffect(() => {
    expandedPanelsRef.current = constrainOpenAIExpandedPanels(panels)
  }, [panels])
  // Preserve splitter and layout while no managed agent exists.
  useEffect(() => {
    panelGroupRef.current?.setLayout(
      collapsed ? { primary: 100, fanout: 0 } : expandedPanelsRef.current
    )
  }, [collapsed])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ResizablePanelGroup
        key={targetId}
        orientation="horizontal"
        id="desktop-openai-panels"
        groupRef={panelGroupRef}
        defaultLayout={initialPanels}
        onLayoutChanged={(layout, meta) => {
          if (!meta.isUserInteraction) return
          commitOpenAIUserPanelLayout(
            layout,
            collapsed,
            onPanelsChange,
            onCollapsedChange
          )
          endResize()
        }}
      >
        <ResizablePanel
          id="primary"
          defaultSize={`${initialPanels.primary}%`}
          minSize={`${MIN_OPENAI_PRIMARY_PERCENT}%`}
          maxSize="100%"
        >
          <div className="flex h-full min-h-0 flex-col gap-2 pr-2">
            <div className="flex h-7 shrink-0 items-center justify-between gap-2">
              <span className="text-[10px] font-semibold tracking-widest text-muted-foreground uppercase">
                PRIMARY SESSION
              </span>
              <div className="flex items-center gap-1">
                {connected && verifiedSurfaceReady && (
                  <StatusBadge tone="success" className="gap-1.5">
                    <CircleCheck data-icon="inline-start" />
                    Connected
                  </StatusBadge>
                )}
                <Badge variant="outline" className="font-normal">
                  ChatGPT
                </Badge>
              </div>
            </div>
            <NativeSurfaceRegion
              surfaceId={primary?.surface_id}
              label="Primary ChatGPT surface"
              active={connected}
              keepVisible
              revealNonce={primaryRevealNonce}
              obscured={obscured || menuOccluded || resizePhase === "dragging"}
              resizePreview={resizePhase !== "idle"}
              onNativeReady={nativeSurfaceReady}
              emptyDescription={
                connected &&
                chatGPTStatus &&
                !chatGPTStatus.desktop_host_available
                  ? "No Desktop ChatGPT WebView host is attached to this runtime. Connect a supported Desktop client to sign in here."
                  : chatGPTStatus?.desktop_host_available
                    ? chatGPTStatus.desktop_profile_ready
                      ? chatGPTStatus.desktop_primary_attached
                        ? "Connecting the authenticated Desktop WebView to this workspace."
                        : "Restoring the authenticated Desktop WebView automatically."
                      : "Select Sign in to ChatGPT above to open this WebView and log in using its private Desktop profile."
                    : undefined
              }
            />
          </div>
        </ResizablePanel>
        <ResizableHandle
          withHandle
          aria-label="Resize managed agents pane"
          className={collapsed ? "w-1" : undefined}
          onPointerDownCapture={(event) => {
            if (event.button === 0) beginResize()
          }}
          onPointerUpCapture={endResize}
          onPointerCancelCapture={endResize}
        />
        <ResizablePanel
          id="fanout"
          defaultSize={`${initialPanels.fanout}%`}
          minSize="20%"
          maxSize={`${MAX_OPENAI_FANOUT_PERCENT}%`}
          collapsible
          collapsedSize="0%"
          collapsedThreshold="8%"
        >
          <div className="flex h-full min-h-0 min-w-0 flex-col gap-2 pl-2">
            <div className="flex h-7 shrink-0 items-center justify-between gap-2">
              <span className="text-[10px] font-semibold tracking-widest text-muted-foreground uppercase">
                MANAGED AGENTS
              </span>
              <div className="flex items-center gap-1">
                <Badge variant="secondary">{children.length} sessions</Badge>
                {terminalTabs.length > 0 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label="Close all finished agents"
                    onClick={() =>
                      setDismissedTabs((old) => [
                        ...old,
                        ...terminalTabs.map(({ agent }) => agent.id),
                      ])
                    }
                  >
                    Close all
                  </Button>
                )}
              </div>
            </div>

            <OpenAIAgentTabs
              {...agents}
              tabMenuOpen={tabMenuOpen}
              setTabMenuOpen={setTabMenuOpen}
              setOverflowMenuOpen={setOverflowMenuOpen}
              menuPresentationReady={menuPresentationReady}
            />
            {current && (
              <div className="flex min-h-8 shrink-0 items-center gap-2">
                <SemanticStatusBadge status={current.agent.state} />
                <span className="truncate text-xs text-muted-foreground">
                  {current.agent.backend} · turn {current.agent.turn} ·{" "}
                  {current.agent.workspace_id}
                </span>
                <Button
                  variant="outline"
                  size="icon-sm"
                  className="ml-auto"
                  disabled={
                    !isExecutingOpenAIAgent(current.agent.state) ||
                    cancelling === current.agent.id
                  }
                  aria-label="Cancel selected agent"
                  onClick={() => void cancelAgent(current.agent.id)}
                >
                  <Square />
                </Button>
              </div>
            )}
            {fanoutVisible &&
            synchronized &&
            current?.live &&
            isExecutingOpenAIAgent(current.agent.state) ? (
              <NativeSurfaceRegion
                surfaceId={current.surfaceId}
                label={"Managed agent " + current.agent.id + " surface"}
                active={connected}
                obscured={
                  obscured || menuOccluded || resizePhase === "dragging"
                }
                resizePreview={resizePhase !== "idle"}
                onNativeReady={nativeSurfaceReady}
              />
            ) : fanoutVisible &&
              current &&
              isClosableAgent(current.agent.state) &&
              runId &&
              synchronized ? (
              <ReleasedAgentInspect
                key={`${targetId}/${connectionGeneration}/${runId}/${current.agent.id}`}
                agent={current.agent}
                targetId={targetId}
                generation={connectionGeneration}
                runId={runId}
                connected={connected}
              />
            ) : (
              <Empty className="min-h-0 flex-1 border">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <Bot />
                  </EmptyMedia>
                  <EmptyTitle>
                    {current?.agent.state ?? "No managed agents"}
                  </EmptyTitle>
                  <EmptyDescription>
                    {current
                      ? "Agent execution remains inspectable. Its native WebSurface has been released by the Go runtime."
                      : "Spawn an agent to view its ChatGPT session here."}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
          </div>
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  )
}
