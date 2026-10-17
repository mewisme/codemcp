import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"

import { Button } from "@/components/ui/button"
import { TooltipProvider } from "@/components/ui/tooltip"

import { PromptPickerDialog } from "./workspace-toolbar"

it("collects required Prompt arguments, invokes Go render-insert once, then closes without submitting", async () => {
  const user = userEvent.setup()
  const onInjectPrompt = vi.fn().mockResolvedValue(true)
  const onOpenChange = vi.fn()
  render(
    <TooltipProvider>
      <PromptPickerDialog
        open
        onOpenChange={onOpenChange}
        trigger={<Button>Browse Prompts</Button>}
        workspaces={[]}
        workspaceId=""
        loading={false}
        injectingPromptName={null}
        primaryReady
        prompts={[
          {
            scope: "global",
            definition: {
              version: 1,
              name: "report",
              description: "Report",
              messages: [
                {
                  role: "user",
                  content: { type: "text", text: "Report {{topic}}" },
                },
              ],
              arguments: [
                { name: "topic", required: true, description: "Report topic" },
              ],
            },
          },
        ]}
        onSelectWorkspace={vi.fn()}
        onInjectPrompt={onInjectPrompt}
      />
    </TooltipProvider>
  )
  const dialog = screen.getByRole("dialog", { name: "Insert Prompt" })
  await user.click(
    within(dialog).getByRole("button", { name: "Insert Prompt report" })
  )
  const submit = within(dialog).getByRole("button", {
    name: "Insert rendered Prompt into draft",
  })
  expect(submit).toBeDisabled()
  await user.type(
    within(dialog).getByRole("textbox", { name: /topic/ }),
    "security"
  )
  expect(submit).toBeEnabled()
  await user.click(submit)
  expect(onInjectPrompt).toHaveBeenCalledTimes(1)
  expect(onInjectPrompt).toHaveBeenCalledWith("report", { topic: "security" })
  expect(onOpenChange).toHaveBeenCalledWith(false)
})
