import type { RuntimeTargetView } from "@/native/runtime"

import { setupStep } from "../model"
import type { OnboardingStepId } from "../types"
import type { WizardSetup } from "./config-review"
import { OptionalCapabilitiesStep } from "./optional-capabilities"
import { ReviewApplyStep } from "./review-apply"
import { RuntimeReviewStep } from "./runtime"
import { SystemStep } from "./system"
import { WelcomeStep } from "./welcome"

// Each step consumes the one controller owned by DesktopSetupWizard.
// No step mounts another inventory/session/configuration controller.
export function WizardStepContent({
  current,
  setup,
  target,
}: {
  current: OnboardingStepId
  setup: WizardSetup
  target?: RuntimeTargetView
}) {
  switch (current) {
    case "welcome":
    case "system":
      return (
        <div className="space-y-5">
          <WelcomeStep
            busy={Boolean(setup.busy)}
            selected={setup.onboarding.selected_target_id ?? ""}
            targets={setup.targets}
            issues={setup.discoveryIssues}
            onRefresh={() => void setup.refresh()}
            onSelect={(value) => void setup.selectTarget(value)}
          />
          <SystemStep
            target={target}
            components={
              setupStep(setup.inventory, "core.runtime")?.components ?? []
            }
          />
        </div>
      )
    case "runtime":
    case "access":
    case "shell":
      return <RuntimeReviewStep setup={setup} />
    case "chatgpt":
    case "clients":
    case "integrations":
    case "tunnel":
      return <OptionalCapabilitiesStep setup={setup} />
    case "preferences":
    case "finish":
      return <ReviewApplyStep setup={setup} target={target} />
  }
}
