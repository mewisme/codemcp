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
import { Skeleton } from "@/components/ui/skeleton"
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
      <div className="flex flex-col gap-3" aria-label="Loading setup status">
        <Skeleton className="h-10 w-2/3" />
        <Skeleton className="h-36 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    )

  return (
    <section
      className={compact ? "flex flex-col gap-4" : "flex w-full flex-col gap-5"}
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-[10px] font-semibold tracking-widest text-muted-foreground uppercase">
            RUNTIME CONFIGURATION
          </p>
          <div className="flex items-center gap-2">
            <Settings2 className="size-4 text-muted-foreground" />
            <h1 className="text-xl font-semibold tracking-tight">Setup</h1>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            Canonical readiness and settings from the selected CodeMCP runtime.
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

      <Card size="sm">
        <CardHeader className="pb-2">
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
        <CardContent className="flex flex-col gap-4">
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
        <div className="grid items-start gap-3 xl:grid-cols-2">
          {setup.inventory?.steps.map((step) => (
            <SetupStepCard
              key={step.id}
              busy={setup.busy}
              progress={setup.progress.filter(
                (item) => item.step_id === step.id
              )}
              skipped={isPresentationSkipped(setup.onboarding, step.id)}
              step={step}
              onExecute={(id) => void setup.executeStep(id)}
              onSkip={(id) => void setup.skip(id)}
              onVerify={(id) => void setup.verifyStep(id)}
            />
          ))}
        </div>
      </div>

      {!setup.inventory && setup.targets.length === 0 ? (
        <Alert>
          <AlertDescription>
            No runtime target is currently discoverable. Install or expose the
            CodeMCP runtime binary for this host, then refresh.
          </AlertDescription>
        </Alert>
      ) : null}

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
