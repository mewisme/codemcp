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

import { useStatusToast } from "../../shell/use-status-toast"

export function FinishStep({
  targetName,
  ready,
  requiredSteps,
}: {
  targetName: string
  ready: boolean
  requiredSteps: Array<{
    id: string
    title: string
    ready: boolean
    existing: boolean
  }>
}) {
  useStatusToast({
    id: "desktop-setup-finish-readiness",
    level: ready ? "success" : "error",
    duration: ready ? 4500 : Infinity,
    represented: ready,
    message: ready
      ? "Required setup currently reports ready."
      : "Required setup is not healthy. Return to the preceding steps and retry Apply setup.",
  })
  return (
    <Card>
      <CardHeader>
        <CardTitle>Ready to enter Desktop</CardTitle>
        <CardDescription>
          Configuration has been applied and required runtime health verified.
          Desktop is connected to {targetName}.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <ItemGroup className="gap-2">
          {requiredSteps.map((step) => (
            <Item key={step.id} variant="muted">
              <ItemContent>
                <ItemTitle>{step.title}</ItemTitle>
                <ItemDescription>
                  {step.existing
                    ? "Existing installation reused"
                    : "Canonical setup"}
                </ItemDescription>
              </ItemContent>
              <StatusBadge tone={step.ready ? "success" : "warn"}>
                {step.ready ? "Ready" : "Incomplete"}
              </StatusBadge>
            </Item>
          ))}
        </ItemGroup>
      </CardContent>
    </Card>
  )
}
