import { RefreshCw } from "lucide-react"

import { StatusBadge } from "@/components/display/status-badge"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Progress } from "@/components/ui/progress"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Spinner } from "@/components/ui/spinner"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { cn } from "@/lib/utils"
import type { DesktopRuntimeBinding } from "@/runtime/runtime-client"

import { useStatusToast } from "../shell/use-status-toast"
import type { DesktopSetupClient } from "./client"
import { ConfigScopeStep } from "./config-scope"
import { useDesktopSetupController } from "./controller"
import {
  isPresentationSkipped,
  requiredSetupProgress,
  requiredSetupReady,
} from "./model"
import { SetupStepCard } from "./step-card"
import { useSetupErrorToast } from "./use-setup-error-toast"

export function DesktopSetupDashboard({
  client,
  compact = false,
  session,
  onSelectRuntimeTarget,
}: {
  client: DesktopSetupClient
  compact?: boolean
  session?: DesktopRuntimeBinding
  onSelectRuntimeTarget?: (targetId: string) => Promise<boolean>
}) {
  const setup = useDesktopSetupController(client, false, {
    session,
    selectActiveTarget: onSelectRuntimeTarget,
  })
  useSetupErrorToast("desktop-setup-dashboard-error", setup.error)
  useStatusToast({
    id: "desktop-setup-dashboard-no-targets",
    level: "warning",
    message:
      !setup.loading && !setup.inventory && !setup.targets.length
        ? "No runtime target is currently discoverable. Install or expose the CodeMCP runtime binary for this host, then refresh."
        : null,
    action: { label: "Refresh targets", onClick: () => void setup.refresh() },
  })
  const target = setup.targets.find(
    (item) => item.target_id === setup.onboarding.selected_target_id
  )
  const requiredProgress = requiredSetupProgress(setup.inventory)
  const requiredSteps =
    setup.inventory?.steps.filter((step) => step.importance === "required") ??
    []
  const supportingSteps =
    setup.inventory?.steps.filter((step) => step.importance !== "required") ??
    []
  const renderStep = (step: (typeof requiredSteps)[number]) => (
    <SetupStepCard
      key={step.id}
      busy={setup.busy}
      progress={setup.progress.filter((item) => item.step_id === step.id)}
      skipped={isPresentationSkipped(setup.onboarding, step.id)}
      step={step}
      onExecute={(id) => void setup.executeStep(id)}
      onSkip={(id) => void setup.skip(id)}
      onVerify={(id) => void setup.verifyStep(id)}
    />
  )
  if (setup.loading)
    return (
      <section className="flex flex-col gap-5">
        <div
          role="status"
          aria-label="Loading setup status"
          className="flex items-center gap-3 rounded-xl border bg-card/65 p-5 text-sm text-muted-foreground"
        >
          <Spinner />
          Loading runtime configuration…
        </div>
      </section>
    )

  return (
    <section
      className={compact ? "flex flex-col gap-4" : "flex w-full flex-col gap-5"}
    >
      <Card size="sm">
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <CardTitle>Runtime target</CardTitle>
              <CardDescription>
                Setup always executes in the selected target environment.
              </CardDescription>
            </div>
            <StatusBadge
              tone={requiredSetupReady(setup.inventory) ? "success" : "warn"}
            >
              {requiredSetupReady(setup.inventory)
                ? "Required setup ready"
                : "Required setup incomplete"}
            </StatusBadge>
            <Button
              disabled={setup.loading || Boolean(setup.busy)}
              size="sm"
              variant="outline"
              onClick={() => {
                void setup
                  .refresh()
                  .then(() => setup.loadSettings(undefined, true))
              }}
            >
              <RefreshCw className={setup.busy ? "animate-spin" : ""} />
              Refresh
            </Button>
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Select
            disabled={setup.loading || Boolean(setup.busy)}
            value={setup.onboarding.selected_target_id ?? ""}
            onValueChange={(value) => void setup.selectTarget(value)}
          >
            <SelectTrigger className="w-full sm:max-w-md">
              <SelectValue placeholder="Select a runtime target" />
            </SelectTrigger>
            <SelectContent>
              {setup.targets.map((item) => (
                <SelectItem key={item.target_id} value={item.target_id}>
                  {targetLabel(item)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>Required readiness</span>
              <span>{requiredProgress}%</span>
            </div>
            <Progress value={requiredProgress} />
          </div>
          {target ? (
            <div className="grid gap-2 text-sm sm:grid-cols-2 xl:grid-cols-4">
              <StatusValue label="Platform" value={target.platform} />
              <StatusValue label="Architecture" value={target.arch} />
              <StatusValue
                label="Distribution"
                value={target.distribution || "Native"}
              />
              <StatusValue label="State" value={target.state} />
            </div>
          ) : null}
        </CardContent>
      </Card>

      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="flex flex-col gap-1">
            <h2 className="text-base font-semibold tracking-tight">
              Readiness checklist
            </h2>
            <p className="text-xs text-muted-foreground">
              Each capability is verified by the selected Go runtime.
            </p>
          </div>
          <Badge variant="outline">
            {setup.inventory?.steps.length ?? 0} checks
          </Badge>
        </div>
        <div
          className={cn(
            "grid min-w-0 items-start gap-3",
            requiredSteps.length > 0 &&
              supportingSteps.length > 0 &&
              "xl:grid-cols-2"
          )}
          data-setup-step-columns
        >
          {requiredSteps.length > 0 ? (
            <div
              data-setup-step-column="required"
              role="group"
              aria-label="Required checks"
              className="flex min-w-0 flex-col gap-3"
            >
              {requiredSteps.map(renderStep)}
            </div>
          ) : null}
          {supportingSteps.length > 0 ? (
            <div
              data-setup-step-column="supporting"
              role="group"
              aria-label="Recommended and optional checks"
              className="flex min-w-0 flex-col gap-3"
            >
              {supportingSteps.map(renderStep)}
            </div>
          ) : null}
        </div>
      </div>

      <Separator />

      <div className="flex flex-col gap-4">
        <div>
          <h2 className="text-base font-semibold tracking-tight">
            Configuration
          </h2>
          <p className="text-sm text-muted-foreground">
            The same canonical config registry used during first run remains
            available here after setup.
          </p>
        </div>
        <Tabs defaultValue="runtime">
          <TabsList variant="line" className="h-auto flex-wrap justify-start">
            <TabsTrigger value="runtime">Runtime</TabsTrigger>
            <TabsTrigger value="access">Access</TabsTrigger>
            <TabsTrigger value="shell">Shell</TabsTrigger>
            <TabsTrigger value="integrations">Integrations</TabsTrigger>
            <TabsTrigger value="tunnel">Tunnel</TabsTrigger>
          </TabsList>
          {(
            ["runtime", "access", "shell", "integrations", "tunnel"] as const
          ).map((section) => (
            <TabsContent key={section} value={section} className="mt-4">
              <ConfigScopeStep
                step={section}
                settings={setup.settings}
                loading={setup.settingsLoading}
                error={setup.settingsError}
                busyKey={setup.settingBusy}
                onSave={setup.saveSetting}
                editable={
                  Boolean(session) && setup.configCatalogReady && !setup.busy
                }
                availability={
                  !setup.onboarding.selected_target_id
                    ? "no-target"
                    : session || !onSelectRuntimeTarget
                      ? "ready"
                      : "offline"
                }
                onRetry={() => void setup.loadSettings(undefined, true)}
              />
            </TabsContent>
          ))}
        </Tabs>
      </div>
    </section>
  )
}

function StatusValue({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-md border bg-muted/25 px-3 py-2.5">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 truncate font-mono text-xs font-medium">
        {value || "-"}
      </div>
    </div>
  )
}

function targetLabel(target: {
  name: string
  distribution?: string
  state: string
}) {
  const suffix = target.distribution ? " · " + target.distribution : ""
  return target.name + suffix + " · " + target.state
}
