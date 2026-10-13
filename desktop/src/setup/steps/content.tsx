import { Network, Sparkles } from "lucide-react"

import type { RuntimeTargetView } from "@/native/runtime"

import { isPresentationSkipped, requiredSetupReady, setupStep } from "../model"
import type { OnboardingStepId } from "../types"
import { ConfigReviewStep, type WizardSetup } from "./config-review"
import { FinishStep } from "./finish"
import { IntegrationsReviewStep } from "./integrations"
import { PreferencesStep } from "./preferences"
import { ReviewCard } from "./review-card"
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
      return (
        <WelcomeStep
          busy={Boolean(setup.busy)}
          selected={setup.onboarding.selected_target_id ?? ""}
          targets={setup.targets}
          issues={setup.discoveryIssues}
          onRefresh={() => void setup.refresh()}
          onSelect={(value) => void setup.selectTarget(value)}
        />
      )
    case "system":
      return (
        <SystemStep
          target={target}
          components={
            setupStep(setup.inventory, "core.runtime")?.components ?? []
          }
        />
      )
    case "runtime":
      return <RuntimeReviewStep setup={setup} />
    case "access":
    case "shell":
    case "tunnel":
      return <ConfigReviewStep step={current} setup={setup} />
    case "chatgpt":
      return (
        <ReviewCard
          icon={Sparkles}
          title="ChatGPT workspace"
          description="Desktop keeps ChatGPT profile state in the native launcher. Sign-in and production OpenAI workspace hosting are configured from the OpenAI workspace after runtime setup."
          skipped={isPresentationSkipped(setup.onboarding, "chatgpt")}
        />
      )
    case "clients":
      return (
        <ReviewCard
          icon={Network}
          title="Client connections"
          description="Telegram Mini App, CLI/TUI, MCP clients, and native Desktop remain separate surfaces. You can connect additional clients after first run without changing required runtime readiness."
          skipped={isPresentationSkipped(setup.onboarding, "clients")}
        />
      )
    case "integrations":
      return <IntegrationsReviewStep setup={setup} />
    case "preferences":
      return <PreferencesStep />
    case "finish":
      return (
        <FinishStep
          targetName={target?.name ?? "Selected runtime"}
          ready={requiredSetupReady(setup.inventory)}
          requiredSteps={
            setup.inventory?.steps.filter(
              (step) => step.importance === "required"
            ) ?? []
          }
        />
      )
  }
}
