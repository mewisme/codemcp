import { EyeOff, X } from "lucide-react"
import type { Dispatch, SetStateAction } from "react"

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"

import { ManagedAgentTabStrip } from "./managed-agent-tab-strip"
import { isClosableAgent, type useOpenAIAgents } from "./use-openai-agents"

type Props = Pick<
  ReturnType<typeof useOpenAIAgents>,
  "children" | "current" | "unreadIds" | "setSelected" | "setDismissedTabs" | "setHidden"
> & {
  tabMenuOpen: boolean
  setTabMenuOpen: Dispatch<SetStateAction<boolean>>
  setOverflowMenuOpen: Dispatch<SetStateAction<boolean>>
  menuPresentationReady: boolean
}

export function OpenAIAgentTabs({
  children,
  current,
  unreadIds,
  setSelected,
  setDismissedTabs,
  setHidden,
  tabMenuOpen,
  setTabMenuOpen,
  setOverflowMenuOpen,
  menuPresentationReady,
}: Props) {
  return (
    <ContextMenu
      open={tabMenuOpen && menuPresentationReady}
      onOpenChange={setTabMenuOpen}
    >
      <ContextMenuTrigger asChild>
        <div className="w-full min-w-0 shrink-0">
          <ManagedAgentTabStrip
            children={children}
            current={current}
            unreadIds={unreadIds}
            onSelect={setSelected}
            onContextSelect={setSelected}
            onClose={(id) =>
              setDismissedTabs((previous) => [...previous, id])
            }
            onMenuOpenChange={setOverflowMenuOpen}
          />
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem
          disabled={!current}
          onSelect={() =>
            current && setHidden((old) => [...old, current.agent.id])
          }
        >
          <EyeOff /> Hide selected tab
        </ContextMenuItem>
        {current && isClosableAgent(current.agent.state) && (
          <ContextMenuItem
            onSelect={() =>
              setDismissedTabs((old) => [...old, current.agent.id])
            }
          >
            <X /> Close selected tab
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}
