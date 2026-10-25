import { Checkbox } from "@/components/ui/checkbox"

import { isPresentationSkipped } from "../model"
import { SetupStepCard } from "../step-card"
import { ConfigReviewStep, type WizardSetup } from "./config-review"

export function IntegrationsReviewStep({
  setup,
  showConfig = true,
}: {
  setup: WizardSetup
  showConfig?: boolean
}) {
  return (
    <div className="space-y-4">
      {showConfig ? (
        <ConfigReviewStep step="integrations" setup={setup} />
      ) : null}
      {setup.inventory?.steps
        .filter((step) => step.importance !== "required")
        .map((step) => (
          <div key={step.id} className="space-y-2">
            <SetupStepCard
              busy={setup.busy}
              progress={setup.progress.filter(
                (item) => item.step_id === step.id
              )}
              skipped={isPresentationSkipped(setup.onboarding, step.id)}
              step={step}
              onSkip={(id) => void setup.skip(id)}
            />
            {!step.ready &&
            !isPresentationSkipped(setup.onboarding, step.id) ? (
              <label className="flex items-center gap-2 px-2 text-sm">
                <Checkbox
                  checked={setup.queuedSteps.includes(step.id)}
                  onCheckedChange={(checked) =>
                    setup.queueStep(step.id, checked === true)
                  }
                />
                Include {step.title} when applying setup
              </label>
            ) : null}
          </div>
        ))}
    </div>
  )
}
