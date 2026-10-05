import { RefreshCw, Settings2 } from "lucide-react"

import { Alert, AlertDescription } from "@/components/ui/alert"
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"

import type { DesktopSetupClient } from "./client"
import { ConfigScopeStep } from "./config-scope"
import { useDesktopSetupController } from "./controller"
import {
  isPresentationSkipped,
  requiredSetupProgress,
  requiredSetupReady,
} from "./model"
import { SetupStepCard } from "./step-card"

export function DesktopSetupDashboard({
  client,
  compact = false,
}: {
  client: DesktopSetupClient
  compact?: boolean
}) {
  const setup = useDesktopSetupController(client)
  const target = setup.targets.find(
    (item) => item.target_id === setup.onboarding.selected_target_id
  )
  const requiredProgress = requiredSetupProgress(setup.inventory)

  if (setup.loading)
    return (
      <div className="flex min-h-48 items-center justify-center text-sm text-muted-foreground">
        Loading setup status...
      </div>
    )

  return (
    <div
      className={compact ? "space-y-4" : "mx-auto w-full max-w-5xl space-y-6"}
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <Settings2 className="size-5" />
            <h1 className="text-xl font-semibold">Setup</h1>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            Canonical runtime readiness comes from the selected CodeMCP target.
          </p>
        </div>
        <Button
          disabled={Boolean(setup.busy)}
          size="sm"
          variant="outline"
          onClick={() => void setup.refresh()}
        >
          <RefreshCw className={setup.busy ? "animate-spin" : ""} />
          Refresh
        </Button>
      </div>

      {setup.error ? (
        <Alert variant="destructive">
          <AlertDescription>{setup.error}</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <CardTitle>Runtime target</CardTitle>
              <CardDescription>
                Setup always executes in the selected target environment.
              </CardDescription>
            </div>
            <Badge
              variant={
                requiredSetupReady(setup.inventory) ? "secondary" : "outline"
              }
            >
              {requiredSetupReady(setup.inventory)
                ? "Required setup ready"
                : "Required setup incomplete"}
            </Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <Select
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
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>Required readiness</span>
              <span>{requiredProgress}%</span>
            </div>
            <Progress value={requiredProgress} />
          </div>
          {target ? (
            <div className="grid gap-2 text-sm sm:grid-cols-2 lg:grid-cols-4">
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

      <Separator />

      {setup.inventory?.steps.map((step) => (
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
      ))}

      {!setup.inventory && setup.targets.length === 0 ? (
        <Alert>
          <AlertDescription>
            No runtime target is currently discoverable. Install or expose the
            CodeMCP runtime binary for this host, then refresh.
          </AlertDescription>
        </Alert>
      ) : null}

      <Separator />

      <div className="space-y-4">
        <div>
          <h2 className="text-lg font-semibold">Configuration</h2>
          <p className="text-sm text-muted-foreground">
            The same canonical config registry used during first run remains
            available here after setup.
          </p>
        </div>
        <Tabs defaultValue="runtime">
          <TabsList className="h-auto flex-wrap justify-start">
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
              />
            </TabsContent>
          ))}
        </Tabs>
      </div>
    </div>
  )
}

function StatusValue({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border bg-muted/20 p-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 truncate font-mono text-xs">{value || "-"}</div>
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
