import { StatusBadge } from "@/components/display/status-badge"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item"
import type { RuntimeTargetView } from "@/native/runtime"

import { requiredSetupReady } from "../model"
import type { WizardSetup } from "./config-review"
import { PreferencesStep } from "./preferences"

export function ReviewApplyStep({
  setup,
  target,
}: {
  setup: WizardSetup
  target?: RuntimeTargetView
}) {
  const required =
    setup.inventory?.steps.filter((step) => step.importance === "required") ??
    []
  const optional =
    setup.inventory?.steps.filter(
      (step) =>
        setup.queuedSteps.includes(step.id) &&
        !setup.onboarding.skipped_optional_ids.includes(step.id)
    ) ?? []
  const edits = Object.values(setup.pendingSettings)

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>
            Confirm changes to {target?.name ?? "selected runtime"}
          </CardTitle>
          <CardDescription>
            Applying installs missing required components, performs only the
            optional actions and configuration changes listed here, and asks Go
            to verify required readiness. Nothing below runs when you navigate
            or close.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <ItemGroup className="gap-2">
            {required.map((step) => (
              <Item key={step.id} variant="muted">
                <ItemContent>
                  <ItemTitle>{step.title}</ItemTitle>
                  <ItemDescription>
                    {step.ready
                      ? "Verify existing installation"
                      : "Install or repair, then verify with Go"}
                  </ItemDescription>
                </ItemContent>
                <StatusBadge tone={step.ready ? "success" : "warn"}>
                  {step.ready ? "Ready" : "Required"}
                </StatusBadge>
              </Item>
            ))}
            {optional.map((step) => (
              <Item key={step.id} variant="muted">
                <ItemContent>
                  <ItemTitle>{step.title}</ItemTitle>
                  <ItemDescription>
                    Optional installation selected
                  </ItemDescription>
                </ItemContent>
              </Item>
            ))}
            {edits.map(({ item, action, value }) => (
              <Item key={item.Spec.Key} variant="muted">
                <ItemContent>
                  <ItemTitle>{item.Spec.Label}</ItemTitle>
                  <ItemDescription>
                    {item.Spec.Key} · {action}
                    {item.Spec.Secret || item.Spec.Sensitive
                      ? " · protected value"
                      : ` · proposed value: ${value}`}
                  </ItemDescription>
                </ItemContent>
              </Item>
            ))}
          </ItemGroup>
          {required.length === 0 ? (
            <p className="text-sm text-destructive">
              Required Go setup inventory is unavailable. Refresh the runtime
              before applying.
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              {requiredSetupReady(setup.inventory)
                ? "Required components currently report ready."
                : "Required components need repair on Apply."}
              {optional.length + edits.length === 0
                ? " No optional changes staged."
                : ` ${optional.length} optional action(s) and ${edits.length} setting change(s) staged.`}
            </p>
          )}
        </CardContent>
      </Card>
      <PreferencesStep />
    </div>
  )
}
