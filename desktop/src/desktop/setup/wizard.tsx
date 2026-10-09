import type { CSSProperties } from "react"
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Laptop,
  Network,
  RefreshCw,
  Sparkles,
  Wrench,
} from "lucide-react"

import { useTheme } from "@/components/layout/theme-provider"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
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
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item"
import { Progress } from "@/components/ui/progress"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar"

import type { DesktopSetupClient } from "./client"
import type { RuntimeTargetView } from "../native"
import { DesktopAppIcon } from "../app-icon"
import { ConfigScopeStep } from "./config-scope"
import { useDesktopSetupController } from "./controller"
import {
  canReviewRuntimeSetup,
  isConfigReviewStep,
  isPresentationSkipped,
  onboardingSteps,
  requiredSetupReady,
  setupStep,
  stepIndex,
} from "./model"
import { SetupStepCard } from "./step-card"
import type { OnboardingStepId, SetupComponent } from "./types"

const setupSidebarStyle = {
  "--sidebar-width": "16.5rem",
  "--sidebar-width-icon": "3rem",
} as CSSProperties

export function DesktopSetupWizard({
  client,
  onComplete,
}: {
  client: DesktopSetupClient
  onComplete: () => void
}) {
  const setup = useDesktopSetupController(client, true)
  const current = setup.onboarding.last_step
  const currentIndex = Math.max(0, stepIndex(current))
  const currentMeta = onboardingSteps[currentIndex] ?? onboardingSteps[0]
  const core = setupStep(setup.inventory, "core.runtime")
  const target = setup.targets.find(
    (item) => item.target_id === setup.onboarding.selected_target_id
  )

  async function go(next: OnboardingStepId) {
    await setup.moveTo(current, next)
  }

  async function complete() {
    await setup.complete()
  }

  if (setup.loading)
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        Inspecting local setup...
      </div>
    )

  const previous =
    currentIndex > 0 ? onboardingSteps[currentIndex - 1]?.id : undefined
  const next =
    currentIndex < onboardingSteps.length - 1
      ? onboardingSteps[currentIndex + 1]?.id
      : undefined
  const nextDisabled =
    !canReviewRuntimeSetup(target) ||
    (isConfigReviewStep(current) && !setup.configCatalogReady) ||
    (current === "preferences" && !setup.configCatalogReady)
  const percent = setup.onboarding.completed
    ? 100
    : Math.round(
        (setup.onboarding.completed_ui_steps.filter((step) => step !== "finish")
          .length /
          (onboardingSteps.length - 1)) *
          100
      )

  return (
    <SidebarProvider
      defaultOpen
      style={setupSidebarStyle}
      className="desktop-shell-sidebar h-full min-h-0 overflow-hidden bg-background"
    >
      <Sidebar
        collapsible="offcanvas"
        className="border-r border-sidebar-border"
        aria-label="Setup steps"
      >
        <SidebarHeader className="border-b border-sidebar-border px-4 pt-6 pb-5">
          <div className="flex items-center gap-3">
            <DesktopAppIcon className="size-10 rounded-xl border border-sidebar-border bg-sidebar-accent object-contain p-1" />
            <div className="min-w-0">
              <div className="text-sm font-semibold tracking-tight">
                CodeMCP
              </div>
              <div className="text-[11px] font-medium tracking-wider text-sidebar-foreground/60 uppercase">
                Getting started
              </div>
            </div>
          </div>
        </SidebarHeader>
        <SidebarContent className="gap-3 px-3 pt-4">
          <SidebarGroup className="gap-2 p-0">
            <div className="flex flex-col gap-2 px-2 pb-2">
              <div className="flex items-center justify-between text-[11px] font-medium text-sidebar-foreground/70">
                <span>Setup progress</span>
                <span>{percent}%</span>
              </div>
              <Progress value={percent} className="h-1.5" />
            </div>
            <SidebarGroupContent>
              <SidebarMenu className="gap-0.5">
                {onboardingSteps.map((step, index) => {
                  const completed =
                    setup.onboarding.completed_ui_steps.includes(step.id) ||
                    index < currentIndex
                  const canOpen = completed || index <= currentIndex
                  return (
                    <SidebarMenuItem key={step.id}>
                      <SidebarMenuButton
                        disabled={!canOpen}
                        isActive={step.id === current}
                        size="sm"
                        className="h-9 rounded-md px-2.5 data-[active=true]:font-semibold"
                        onClick={() => {
                          if (canOpen) void setup.navigateTo(step.id)
                        }}
                      >
                        <span className="flex size-5 shrink-0 items-center justify-center rounded-md border border-sidebar-border bg-sidebar-accent text-[10px] font-medium">
                          {completed ? (
                            <Check className="size-3.5" />
                          ) : (
                            String(index + 1).padStart(2, "0")
                          )}
                        </span>
                        <span className="flex-1 truncate">{step.title}</span>
                        {presentationStepSkipped(
                          setup.onboarding.skipped_optional_ids,
                          step.id
                        ) ? (
                          <Badge
                            variant="outline"
                            className="ml-auto text-[10px]"
                          >
                            Skipped
                          </Badge>
                        ) : null}
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  )
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        </SidebarContent>
      </Sidebar>

      <SidebarInset className="min-w-0 overflow-hidden">
        <header className="flex h-[4.25rem] shrink-0 items-center gap-3 border-b bg-background px-4 sm:px-6">
          <SidebarTrigger />
          <Separator orientation="vertical" className="h-7" />
          <div className="min-w-0 flex-1">
            <div className="text-[10px] font-semibold tracking-widest text-muted-foreground uppercase">
              FIRST-RUN SETUP
            </div>
            <div className="truncate text-sm font-semibold tracking-tight">
              {currentMeta.title}
            </div>
          </div>
          <Badge variant="secondary">
            Step {currentIndex + 1} of {onboardingSteps.length}
          </Badge>
        </header>

        <ScrollArea className="min-h-0 flex-1 bg-muted/25">
          <div className="mx-auto flex w-full max-w-4xl flex-col gap-5 p-4 pb-16 sm:p-6 lg:p-8">
            <div className="flex flex-col gap-1">
              <span className="text-[10px] font-semibold tracking-widest text-muted-foreground uppercase">
                CONFIGURATION · {currentIndex + 1}/{onboardingSteps.length}
              </span>
              <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">
                {currentMeta.title}
              </h1>
              <p className="max-w-2xl text-sm text-muted-foreground">
                {currentMeta.description}
              </p>
            </div>

            {setup.error ? (
              <Alert variant="destructive">
                <AlertDescription>{setup.error}</AlertDescription>
              </Alert>
            ) : null}

            {current === "welcome" ? (
              <WelcomeStep
                busy={Boolean(setup.busy)}
                selected={setup.onboarding.selected_target_id ?? ""}
                targets={setup.targets}
                issues={setup.discoveryIssues}
                onRefresh={() => void setup.refresh()}
                onSelect={(value) => void setup.selectTarget(value)}
              />
            ) : null}

            {current === "system" ? (
              <SystemStep target={target} components={core?.components ?? []} />
            ) : null}

            {current === "runtime" ? (
              <div className="space-y-4">
                {core ? (
                  <SetupStepCard
                    busy={setup.busy}
                    progress={setup.progress.filter(
                      (item) => item.step_id === core.id
                    )}
                    step={core}
                  />
                ) : (
                  <MissingInventory />
                )}
                <Alert>
                  <AlertDescription>
                    Runtime installation and configuration changes are only
                    applied after you review the setup and select Apply setup.
                  </AlertDescription>
                </Alert>
                <ConfigScopeStep
                  step="runtime"
                  settings={setup.settings}
                  loading={setup.settingsLoading}
                  error={setup.settingsError}
                  busyKey={setup.settingBusy}
                  onSave={setup.saveSetting}
                  pendingSettings={setup.pendingSettings}
                  deferred
                />
              </div>
            ) : null}

            {current === "access" ? (
              <ConfigScopeStep
                step="access"
                settings={setup.settings}
                loading={setup.settingsLoading}
                error={setup.settingsError}
                busyKey={setup.settingBusy}
                onSave={setup.saveSetting}
                pendingSettings={setup.pendingSettings}
                deferred
              />
            ) : null}

            {current === "shell" ? (
              <ConfigScopeStep
                step="shell"
                settings={setup.settings}
                loading={setup.settingsLoading}
                error={setup.settingsError}
                busyKey={setup.settingBusy}
                onSave={setup.saveSetting}
                pendingSettings={setup.pendingSettings}
                deferred
              />
            ) : null}

            {current === "chatgpt" ? (
              <ReviewCard
                icon={Sparkles}
                title="ChatGPT workspace"
                description="Desktop keeps ChatGPT profile state in the native launcher. Sign-in and production OpenAI workspace hosting are configured from the OpenAI workspace after runtime setup."
                skipped={isPresentationSkipped(setup.onboarding, "chatgpt")}
              />
            ) : null}

            {current === "clients" ? (
              <ReviewCard
                icon={Network}
                title="Client connections"
                description="Browser Admin, Telegram Mini App, MCP clients, and Desktop remain separate surfaces. You can connect additional clients after first run without changing required runtime readiness."
                skipped={isPresentationSkipped(setup.onboarding, "clients")}
              />
            ) : null}

            {current === "integrations" ? (
              <div className="space-y-4">
                <ConfigScopeStep
                  step="integrations"
                  settings={setup.settings}
                  loading={setup.settingsLoading}
                  error={setup.settingsError}
                  busyKey={setup.settingBusy}
                  onSave={setup.saveSetting}
                  pendingSettings={setup.pendingSettings}
                  deferred
                />
                {setup.inventory?.steps
                  .filter((step) => step.importance !== "required")
                  .map((step) => (
                    <div key={step.id} className="space-y-2">
                      <SetupStepCard
                        busy={setup.busy}
                        progress={setup.progress.filter(
                          (item) => item.step_id === step.id
                        )}
                        skipped={isPresentationSkipped(
                          setup.onboarding,
                          step.id
                        )}
                        step={step}
                        onSkip={(id) => void setup.skip(id)}
                      />
                      {!step.ready &&
                      !isPresentationSkipped(setup.onboarding, step.id) ? (
                        <label className="flex items-center gap-2 px-2 text-sm">
                          <Checkbox
                            checked={setup.queuedSteps.includes(step.id)}
                            onCheckedChange={(checked) =>
                              setup.queueStep(step.id, checked === true)
                            }
                          />
                          Include {step.title} when applying setup
                        </label>
                      ) : null}
                    </div>
                  ))}
              </div>
            ) : null}

            {current === "tunnel" ? (
              <ConfigScopeStep
                step="tunnel"
                settings={setup.settings}
                loading={setup.settingsLoading}
                error={setup.settingsError}
                busyKey={setup.settingBusy}
                onSave={setup.saveSetting}
                pendingSettings={setup.pendingSettings}
                deferred
              />
            ) : null}

            {current === "preferences" ? <PreferencesStep /> : null}

            {current === "finish" ? (
              <FinishStep
                targetName={target?.name ?? "Selected runtime"}
                ready={requiredSetupReady(setup.inventory)}
                requiredSteps={
                  setup.inventory?.steps.filter(
                    (step) => step.importance === "required"
                  ) ?? []
                }
              />
            ) : null}

            <Separator />

            <div className="sticky bottom-0 -mx-4 flex flex-wrap items-center justify-between gap-3 border-t bg-background/95 px-4 py-3 backdrop-blur-sm sm:-mx-6 sm:px-6">
              {previous && current !== "finish" ? (
                <Button
                  disabled={Boolean(setup.busy)}
                  variant="outline"
                  onClick={() => previous && void setup.navigateTo(previous)}
                >
                  <ChevronLeft />
                  Back
                </Button>
              ) : (
                <span />
              )}
              <div className="flex flex-wrap justify-end gap-2">
                {isSkippablePresentationStep(current) && next ? (
                  <Button
                    disabled={Boolean(setup.busy)}
                    variant="ghost"
                    onClick={() => void setup.skip(current, current, next)}
                  >
                    Skip for now
                  </Button>
                ) : null}
                {current === "finish" ? (
                  <Button
                    disabled={!setup.onboarding.completed}
                    onClick={onComplete}
                  >
                    Enter Desktop
                  </Button>
                ) : current === "preferences" ? (
                  <Button
                    disabled={nextDisabled || Boolean(setup.busy)}
                    onClick={() => void complete()}
                  >
                    {setup.busy === "finish"
                      ? "Applying setup..."
                      : "Apply setup"}
                    <ChevronRight />
                  </Button>
                ) : (
                  <Button
                    disabled={!next || nextDisabled || Boolean(setup.busy)}
                    onClick={() => next && void go(next)}
                  >
                    Continue
                    <ChevronRight />
                  </Button>
                )}
              </div>
            </div>
          </div>
        </ScrollArea>
      </SidebarInset>
    </SidebarProvider>
  )
}

function WelcomeStep({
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
          {targetBlocked ? (
            <Alert variant="destructive" className="mt-4">
              <AlertDescription>
                {selectedTarget.ownership_conflict
                  ? "This runtime is owned by a different process. Resolve the ownership conflict before continuing."
                  : selectedTarget.state === "unavailable"
                    ? "The runtime was detected but its health could not be verified. Refresh targets after resolving the reported diagnostics."
                    : selectedTarget.state === "incompatible"
                      ? "The runtime uses an incompatible Desktop protocol. Update it before continuing."
                      : "The runtime is changing state. Wait until it is stopped or ready, then refresh targets."}
                {selectedTarget.diagnostics.length > 0
                  ? " Diagnostics: " +
                    selectedTarget.diagnostics
                      .map((item) => item.code)
                      .join(", ") +
                    "."
                  : ""}
                {selectedTarget.diagnostics.some((item) =>
                  [
                    "stale_endpoint_discovery",
                    "invalid_endpoint_discovery",
                    "endpoint_target_mismatch",
                    "endpoint_run_mismatch",
                    "endpoint_pid_mismatch",
                    "endpoint_runtime_mismatch",
                  ].includes(item.code)
                )
                  ? " The Desktop endpoint metadata does not match the running CodeMCP process. Restart the managed runtime in the selected WSL distribution using the current source, then refresh targets."
                  : ""}
              </AlertDescription>
            </Alert>
          ) : null}
          {!targets.length ? (
            <Alert className="mt-4">
              <AlertDescription>
                No runtime target is discoverable yet. Make the CodeMCP runtime
                available on this host, then refresh targets. For WSL, verify
                that the installed CodeMCP CLI is available to the selected
                distribution.
              </AlertDescription>
            </Alert>
          ) : null}
          {issues.length > 0 ? (
            <Alert className="mt-4">
              <AlertDescription>
                Target discovery diagnostics: {issues.join(", ")}.
              </AlertDescription>
            </Alert>
          ) : null}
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

function SystemStep({
  target,
  components,
}: {
  target?: {
    name: string
    platform: string
    arch: string
    distribution?: string
    state: string
  }
  components: SetupComponent[]
}) {
  const systemComponents = components.filter((component) =>
    ["system", "installation", "migration"].includes(component.id)
  )
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>System target</CardTitle>
          <CardDescription>
            Review the environment before provisioning the required runtime.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-2">
          <Summary label="Target" value={target?.name ?? "-"} />
          <Summary label="Platform" value={target?.platform ?? "-"} />
          <Summary label="Architecture" value={target?.arch ?? "-"} />
          <Summary
            label="Distribution"
            value={target?.distribution || "Native"}
          />
        </CardContent>
      </Card>
      <ItemGroup className="gap-2">
        {systemComponents.map((component) => (
          <Item key={component.id} variant="outline">
            <ItemMedia variant="icon">
              {component.ready ? <Check /> : <Wrench />}
            </ItemMedia>
            <ItemContent>
              <ItemTitle>{component.id}</ItemTitle>
              <ItemDescription>
                {component.detail || component.state}
              </ItemDescription>
            </ItemContent>
            <Badge variant={component.ready ? "secondary" : "outline"}>
              {component.ready ? "Ready" : component.state}
            </Badge>
          </Item>
        ))}
      </ItemGroup>
    </div>
  )
}

function ReviewCard({
  icon: Icon,
  title,
  description,
  skipped,
}: {
  icon: typeof Laptop
  title: string
  description: string
  skipped: boolean
}) {
  return (
    <Card>
      <CardHeader>
        <div className="flex items-start gap-3">
          <span className="flex size-10 items-center justify-center rounded-lg bg-muted">
            <Icon className="size-5" />
          </span>
          <div>
            <CardTitle>{title}</CardTitle>
            <CardDescription className="mt-1">{description}</CardDescription>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <Badge variant="outline">
          {skipped ? "Skipped for now" : "Does not affect required readiness"}
        </Badge>
      </CardContent>
    </Card>
  )
}

function PreferencesStep() {
  const { theme, setTheme } = useTheme()
  return (
    <Card>
      <CardHeader>
        <CardTitle>Desktop preferences</CardTitle>
        <CardDescription>
          Preferences are launcher-local UI state and can be changed later.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Field>
          <FieldLabel>Appearance</FieldLabel>
          <Select
            value={theme}
            onValueChange={(value) => {
              if (value === "light" || value === "dark" || value === "system")
                setTheme(value)
            }}
          >
            <SelectTrigger className="w-full sm:w-56">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="system">System</SelectItem>
              <SelectItem value="light">Light</SelectItem>
              <SelectItem value="dark">Dark</SelectItem>
            </SelectContent>
          </Select>
          <FieldDescription>
            Appearance may use browser storage; setup/session secrets never do.
          </FieldDescription>
        </Field>
      </CardContent>
    </Card>
  )
}

function FinishStep({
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
        <Alert variant={ready ? "default" : "destructive"}>
          <AlertDescription>
            {ready
              ? "Required setup currently reports ready."
              : "Required setup is not healthy. Return to the preceding steps and retry Apply setup."}
          </AlertDescription>
        </Alert>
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
              <Badge variant={step.ready ? "secondary" : "outline"}>
                {step.ready ? "Ready" : "Incomplete"}
              </Badge>
            </Item>
          ))}
        </ItemGroup>
      </CardContent>
    </Card>
  )
}

function Summary({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border bg-muted/20 p-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 text-sm font-medium">{value}</div>
    </div>
  )
}

function MissingInventory() {
  return (
    <Alert variant="destructive">
      <AlertDescription>
        Required runtime setup inventory is unavailable for this target.
      </AlertDescription>
    </Alert>
  )
}

function isSkippablePresentationStep(step: OnboardingStepId) {
  return step === "chatgpt" || step === "clients" || step === "preferences"
}

function presentationStepSkipped(skipped: string[], step: OnboardingStepId) {
  return isSkippablePresentationStep(step) && skipped.includes(step)
}
