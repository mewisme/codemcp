import { setupStep } from "../model"
import { SetupStepCard } from "../step-card"
import { ConfigReviewStep, type WizardSetup } from "./config-review"
import { MissingInventory } from "./missing-inventory"

export function RuntimeReviewStep({ setup }: { setup: WizardSetup }) {
  const core = setupStep(setup.inventory, "core.runtime")
  return (
    <div className="space-y-4">
      {core ? (
        <SetupStepCard
          busy={setup.busy}
          progress={setup.progress.filter((item) => item.step_id === core.id)}
          step={core}
        />
      ) : (
        <MissingInventory />
      )}
      <p className="text-sm text-muted-foreground">
        Runtime installation and configuration changes are applied
        only after you review the setup and select Apply setup.
      </p>
      <ConfigReviewStep step="runtime" setup={setup} />
    </div>
  )
}
