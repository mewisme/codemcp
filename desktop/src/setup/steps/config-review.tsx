import type { ComponentProps } from "react"

import { ConfigScopeStep } from "../config-scope"
import type { useDesktopSetupController } from "../controller"

export type WizardSetup = ReturnType<typeof useDesktopSetupController>

// The five canonical scopes share one deferred editor and the same controller.
// This component must not construct a second session-bound controller.
export function ConfigReviewStep({
  step,
  setup,
}: {
  step: ComponentProps<typeof ConfigScopeStep>["step"]
  setup: WizardSetup
}) {
  return (
    <ConfigScopeStep
      step={step}
      settings={setup.settings}
      loading={setup.settingsLoading}
      error={setup.settingsError}
      busyKey={setup.settingBusy}
      onSave={setup.saveSetting}
      pendingSettings={setup.pendingSettings}
      deferred
    />
  )
}
