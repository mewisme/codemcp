import { useState } from "react"
import { useNavigate } from "react-router-dom"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"

import { DesktopPromptManager } from "./index"
import type { PromptBinding } from "./model"
import { DesktopSkillManager } from "./skills"

export function DesktopPromptResourcesPage({
  binding,
}: {
  binding: PromptBinding
}) {
  const [tab, setTab] = useState("prompts")
  const navigate = useNavigate()
  return (
    <section
      aria-label="Desktop authored resources"
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-3"
    >
      <Tabs
        value={tab}
        onValueChange={setTab}
        className="flex min-h-0 flex-1 flex-col gap-3"
      >
        <TabsList variant="line" aria-label="Authored resources">
          <TabsTrigger value="prompts">Prompts</TabsTrigger>
          <TabsTrigger value="skills">Skills</TabsTrigger>
          <TabsTrigger value="resources">Rules, Memory & Plans</TabsTrigger>
        </TabsList>
        <TabsContent
          value="prompts"
          className="m-0 flex min-h-0 min-w-0 flex-1 flex-col"
        >
          <DesktopPromptManager binding={binding} />
        </TabsContent>
        <TabsContent
          value="skills"
          className="m-0 flex min-h-0 min-w-0 flex-1 flex-col"
        >
          <DesktopSkillManager binding={binding} />
        </TabsContent>
        <TabsContent
          value="resources"
          className="m-0 flex min-h-0 min-w-0 flex-1 flex-col gap-3"
        >
          <div className="rounded-lg border p-4">
            <h2 className="text-sm font-semibold">
              Runtime-authored resources
            </h2>
            <p className="mt-2 text-sm text-muted-foreground">
              Go owns rule, memory and plan authoring. Existing agent-only tools
              cannot be promoted to human operator calls by Desktop without a
              separate Go authorization contract.
            </p>
            <div className="mt-3 flex flex-col gap-2">
              {[
                [
                  "Rules",
                  "instruction.rule.create and rules.path.load",
                  "Agent-only authoring",
                ],
                [
                  "Memory",
                  "memory.get/search/remember/forget/optimize",
                  "Agent-only workspace memory",
                ],
                ["Plans", "plan.create/archive", "Agent-only plan execution"],
                [
                  "Skill authoring",
                  "instruction.skill.create",
                  "Agent-only creation",
                ],
              ].map(([name, operation, classification]) => (
                <div
                  className="flex min-w-0 flex-wrap items-center gap-2 rounded-md border p-3 text-xs"
                  key={name}
                >
                  <strong className="min-w-24">{name}</strong>
                  <span className="min-w-0 flex-1 break-all text-muted-foreground">
                    {operation}
                  </span>
                  <Badge variant="outline">{classification}</Badge>
                </div>
              ))}
            </div>
            <Button
              className="mt-4"
              variant="outline"
              onClick={() => navigate("/advanced")}
            >
              Inspect available Go operator capabilities
            </Button>
          </div>
          <div className="rounded-lg border p-4">
            <h3 className="text-sm font-semibold">
              Future automation integrations
            </h3>
            <p className="mt-2 text-xs text-muted-foreground">
              Auto Prompt setup, event triggers, Automations and History require
              explicit Go capabilities and verified ChatGPT session ownership.
              No URL injection or automatic submission is enabled.
            </p>
            <Badge variant="outline" className="mt-2">
              Not available in this phase
            </Badge>
          </div>
        </TabsContent>
      </Tabs>
    </section>
  )
}
