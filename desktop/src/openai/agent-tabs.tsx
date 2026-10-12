import { Bot, EyeOff, X } from "lucide-react"
import type { Dispatch, SetStateAction } from "react"

import { Button } from "@/components/ui/button"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"

import { isExecutingOpenAIAgent } from "./openai-projection"
import { isClosableAgent, type useOpenAIAgents } from "./use-openai-agents"

type Props = Pick<
  ReturnType<typeof useOpenAIAgents>,
  "children" | "current" | "setSelected" | "setDismissedTabs" | "setHidden"
> & {
  tabMenuOpen: boolean
  setTabMenuOpen: Dispatch<SetStateAction<boolean>>
  menuPresentationReady: boolean
}

export function OpenAIAgentTabs({
  children, current, setSelected, setDismissedTabs, setHidden,
  tabMenuOpen, setTabMenuOpen, menuPresentationReady,
}: Props) {
  return (
              <ContextMenu
                open={tabMenuOpen && menuPresentationReady}
                onOpenChange={setTabMenuOpen}
              >
                <ContextMenuTrigger asChild>
                  <div className="shrink-0">
                    <Tabs
                      value={current?.agent.id ?? ""}
                      onValueChange={setSelected}
                      className="gap-0"
                    >
                      <ScrollArea className="w-full">
                        <TabsList
                          variant="line"
                          className="w-max min-w-full justify-start"
                        >
                          {children.map(({ agent }) => (
                            <div
                              key={agent.id}
                              className="flex shrink-0 items-center"
                            >
                              <TabsTrigger
                                value={agent.id}
                                className="max-w-48 min-w-0"
                                onContextMenu={() => setSelected(agent.id)}
                                onClick={() => setSelected(agent.id)}
                              >
                                <Bot data-icon="inline-start" />
                                <span
                                  className="min-w-0 truncate"
                                  title={agent.title?.trim() || agent.id}
                                >
                                  {agent.title?.trim() || agent.id.slice(-6)}
                                </span>
                                <span
                                  className={
                                    isExecutingOpenAIAgent(agent.state)
                                      ? "text-primary"
                                      : "text-muted-foreground"
                                  }
                                >
                                  ●
                                </span>
                              </TabsTrigger>
                              {isClosableAgent(agent.state) && (
                                <Button
                                  size="icon-xs"
                                  variant="ghost"
                                  aria-label={`Close agent ${agent.id}`}
                                  onClick={() =>
                                    setDismissedTabs((old) => [
                                      ...old,
                                      agent.id,
                                    ])
                                  }
                                >
                                  <X />
                                </Button>
                              )}
                            </div>
                          ))}
                        </TabsList>
                      </ScrollArea>
                    </Tabs>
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
                </ContextMenuContent>
              </ContextMenu>
  )
}
