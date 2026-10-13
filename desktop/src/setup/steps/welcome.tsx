import { Check, Laptop, RefreshCw, Wrench } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { RuntimeTargetView } from "@/native/runtime"

import { useStatusToast } from "../../shell/use-status-toast"
import { canReviewRuntimeSetup } from "../model"

export function WelcomeStep({
  targets,
  selected,
  busy,
  issues,
  onRefresh,
  onSelect,
}: {
  targets: RuntimeTargetView[]
  selected: string
  busy: boolean
  issues: string[]
  onRefresh: () => void
  onSelect: (value: string) => void
}) {
  const selectedTarget = targets.find((target) => target.target_id === selected)
  const targetBlocked = selectedTarget && !canReviewRuntimeSetup(selectedTarget)
  const blockedMessage =
    targetBlocked && selectedTarget
      ? [
          selectedTarget.ownership_conflict
            ? "This runtime is owned by a different process. Resolve the ownership conflict before continuing."
            : selectedTarget.state === "unavailable"
              ? "The runtime was detected but its health could not be verified. Refresh targets after resolving the reported diagnostics."
              : selectedTarget.state === "incompatible"
                ? "The runtime uses an incompatible Desktop protocol. Update it before continuing."
                : "The runtime is changing state. Wait until it is stopped or ready, then refresh targets.",
          selectedTarget.diagnostics.length
            ? `Diagnostics: ${selectedTarget.diagnostics.map((item) => item.code).join(", ")}.`
            : "",
          selectedTarget.diagnostics.some((item) =>
            [
              "stale_endpoint_discovery",
              "invalid_endpoint_discovery",
              "endpoint_target_mismatch",
              "endpoint_run_mismatch",
              "endpoint_pid_mismatch",
              "endpoint_runtime_mismatch",
            ].includes(item.code)
          )
            ? "The Desktop endpoint metadata does not match the running CodeMCP process. Restart the managed runtime in the selected WSL distribution, then refresh targets."
            : "",
        ]
          .filter(Boolean)
          .join(" ")
      : null
  useStatusToast({
    id: "desktop-setup-blocked-target",
    message: blockedMessage,
    action: { label: "Refresh targets", onClick: onRefresh },
  })
  useStatusToast({
    id: "desktop-setup-no-runtime-targets",
    level: "warning",
    message:
      !busy && !targets.length
        ? "No runtime target is discoverable yet. Make CodeMCP available on this host, then refresh targets. For WSL, verify the installed CLI is available."
        : null,
    action: { label: "Refresh targets", onClick: onRefresh },
  })
  useStatusToast({
    id: "desktop-setup-discovery-issues",
    level: "warning",
    message: issues.length
      ? `Target discovery diagnostics: ${issues.join(", ")}.`
      : null,
  })
  return (
    <div className="flex flex-col gap-4">
      <Card size="sm">
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Choose a runtime target</CardTitle>
          <CardDescription>
            Desktop can work with a native runtime or a discovered WSL
            distribution. Setup runs inside the selected target.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="mb-3 flex justify-end">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={onRefresh}
            >
              <RefreshCw /> Refresh targets
            </Button>
          </div>
          <Field>
            <FieldLabel>Runtime target</FieldLabel>
            <Select disabled={busy} value={selected} onValueChange={onSelect}>
              <SelectTrigger className="w-full">
                <SelectValue placeholder="Select a target" />
              </SelectTrigger>
              <SelectContent>
                {targets.map((target) => (
                  <SelectItem key={target.target_id} value={target.target_id}>
                    {target.name}
                    {target.distribution ? " · " + target.distribution : ""}
                    {" · " + target.state}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldDescription>
              The launcher persists only the selected opaque target ID. Runtime
              credentials and session material are never stored in onboarding
              state.
            </FieldDescription>
          </Field>
        </CardContent>
      </Card>
      <div className="grid gap-3 sm:grid-cols-3" aria-label="How setup works">
        <Item variant="outline" size="sm" className="items-start bg-background">
          <ItemMedia variant="icon">
            <Laptop />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>Choose an environment</ItemTitle>
            <ItemDescription>
              Use a native runtime or a discovered WSL distribution.
            </ItemDescription>
          </ItemContent>
        </Item>
        <Item variant="outline" size="sm" className="items-start bg-background">
          <ItemMedia variant="icon">
            <Wrench />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>Review before changes</ItemTitle>
            <ItemDescription>
              Configuration is staged until you confirm setup.
            </ItemDescription>
          </ItemContent>
        </Item>
        <Item variant="outline" size="sm" className="items-start bg-background">
          <ItemMedia variant="icon">
            <Check />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>Verify readiness</ItemTitle>
            <ItemDescription>
              Go checks required capabilities before Desktop opens.
            </ItemDescription>
          </ItemContent>
        </Item>
      </div>
    </div>
  )
}
