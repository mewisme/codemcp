import { Check, ChevronLeft, ChevronRight, Minus } from "lucide-react"
import { type CSSProperties, useId } from "react"

import { StatusBadge } from "@/components/display/status-badge"
import {
  Stepper,
  StepperIndicator,
  StepperItem,
  StepperNav,
  StepperSeparator,
  StepperTrigger,
} from "@/components/reui/stepper"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Progress } from "@/components/ui/progress"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar"
import { cn } from "@/lib/utils"

import { DesktopAppIcon } from "../shell/app-icon"
import type { DesktopSetupClient } from "./client"
import { useDesktopSetupController } from "./controller"
import {
  canReviewRuntimeSetup,
  isConfigReviewStep,
  onboardingSteps,
  stepIndex,
} from "./model"
import { WizardStepContent } from "./steps/content"
import type { OnboardingStepId } from "./types"
import { useSetupErrorToast } from "./use-setup-error-toast"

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
  const stepperId = useId()
  useSetupErrorToast("desktop-setup-wizard-error", setup.error)
  const current = setup.onboarding.last_step
  const currentIndex = Math.max(0, stepIndex(current))
  const currentMeta = onboardingSteps[currentIndex] ?? onboardingSteps[0]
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
              <Stepper
                orientation="vertical"
                value={currentIndex + 1}
                onValueChange={(value) => {
                  const step = onboardingSteps[value - 1]
                  if (
                    !step ||
                    setup.busy ||
                    (value - 1 > currentIndex &&
                      !setup.onboarding.completed_ui_steps.includes(step.id))
                  )
                    return
                  void setup.navigateTo(step.id)
                }}
                aria-label="Setup steps"
              >
                <StepperNav className="w-full gap-0.5">
                  {onboardingSteps.map((step, index) => {
                    const completed =
                      setup.onboarding.completed_ui_steps.includes(step.id) ||
                      index < currentIndex
                    const canOpen = completed || index <= currentIndex
                    const skipped = presentationStepSkipped(
                      setup.onboarding.skipped_optional_ids,
                      step.id
                    )
                    return (
                      <StepperItem
                        key={step.id}
                        step={index + 1}
                        disabled={!canOpen || Boolean(setup.busy)}
                        data-setup-wizard-step={step.id}
                        data-skipped={skipped || undefined}
                        className="relative w-full min-w-0 flex-none! items-stretch! justify-start!"
                      >
                        <StepperTrigger
                          id={`${stepperId}-tab-${index + 1}`}
                          aria-controls={`${stepperId}-panel`}
                          className="h-9 w-full min-w-0 justify-start gap-2 rounded-md px-2.5 text-left text-sm hover:bg-sidebar-accent data-[state=active]:bg-sidebar-accent data-[state=active]:font-semibold"
                        >
                          <StepperIndicator
                            className={cn(
                              "size-5 rounded-md border border-sidebar-border bg-sidebar-accent text-[10px] text-sidebar-foreground data-[state=completed]:bg-primary data-[state=completed]:text-primary-foreground",
                              skipped &&
                                "border-border! bg-muted! text-muted-foreground!"
                            )}
                          >
                            {skipped ? (
                              <Minus className="size-3.5" />
                            ) : completed ? (
                              <Check className="size-3.5" />
                            ) : (
                              String(index + 1).padStart(2, "0")
                            )}
                          </StepperIndicator>
                          <span className="flex-1 truncate">{step.title}</span>
                          {skipped ? (
                            <StatusBadge
                              tone="neutral"
                              className="ml-auto text-[10px]"
                            >
                              Skipped
                            </StatusBadge>
                          ) : null}
                        </StepperTrigger>
                        {index < onboardingSteps.length - 1 && (
                          <StepperSeparator
                            className={cn(
                              "pointer-events-none absolute top-[30px] -bottom-[10px] left-5 h-auto! w-px! bg-border",
                              completed && !skipped && "bg-primary/40"
                            )}
                          />
                        )}
                      </StepperItem>
                    )
                  })}
                </StepperNav>
              </Stepper>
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
          <div
            role="tabpanel"
            id={`${stepperId}-panel`}
            aria-labelledby={`${stepperId}-tab-${currentIndex + 1}`}
            className="mx-auto flex w-full max-w-4xl flex-col gap-5 p-4 pb-16 sm:p-6 lg:p-8"
          >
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

            <WizardStepContent
              current={current}
              setup={setup}
              target={target}
            />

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

function isSkippablePresentationStep(step: OnboardingStepId) {
  return step === "chatgpt" || step === "clients" || step === "preferences"
}

function presentationStepSkipped(skipped: string[], step: OnboardingStepId) {
  return isSkippablePresentationStep(step) && skipped.includes(step)
}
