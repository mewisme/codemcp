import type { ReactNode } from "react"

import { cn } from "@/lib/utils"

import type { SetupStep } from "./types"

/** Independent stacks prevent short supporting cards from inheriting the
 * height of the much taller required runtime card in CSS Grid rows. */
export function SetupStepColumns({
  steps,
  renderStep,
}: {
  steps: readonly SetupStep[]
  renderStep: (step: SetupStep) => ReactNode
}) {
  const required = steps.filter((step) => step.importance === "required")
  const supporting = steps.filter((step) => step.importance !== "required")
  return (
    <div
      data-setup-step-columns
      className={cn(
        "grid min-w-0 items-start gap-3",
        required.length > 0 && supporting.length > 0 && "xl:grid-cols-2"
      )}
    >
      {required.length > 0 ? (
        <div
          data-setup-step-column="required"
          className="flex min-w-0 flex-col gap-3"
        >
          {required.map(renderStep)}
        </div>
      ) : null}
      {supporting.length > 0 ? (
        <div
          data-setup-step-column="supporting"
          className="flex min-w-0 flex-col gap-3"
        >
          {supporting.map(renderStep)}
        </div>
      ) : null}
    </div>
  )
}
