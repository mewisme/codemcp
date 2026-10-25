import { Check, ChevronLeft, ChevronRight } from "lucide-react"
import { type CSSProperties, useEffect, useId, useState } from "react"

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
  onboardingSteps,
  requiredSetupProgress,
  stepIndex,
} from "./model"
import { WizardStepContent } from "./steps/content"
import { FinishStep } from "./steps/finish"
import type { OnboardingStepId } from "./types"
import { useSetupErrorToast } from "./use-setup-error-toast"

const setupSidebarStyle = {
  "--sidebar-width": "16.5rem",
  "--sidebar-width-icon": "3rem",
} as CSSProperties

export function DesktopSetupWizard({
  client,
  mode,
  onClose,
  onComplete,
}: {
  client: DesktopSetupClient
  mode?: "first-run" | "review"
  onClose?: () => void
  onComplete?: () => void
}) {
  const setup = useDesktopSetupController(client, true)
  const stepperId = useId()
  const [entryMode, setEntryMode] = useState<"first-run" | "review" | null>(
    null
  )
  const [applied, setApplied] = useState(false)
  const [reviewStep, setReviewStep] = useState<OnboardingStepId>("welcome")
  useSetupErrorToast("desktop-setup-wizard-error", setup.error)

  useEffect(() => {
    if (setup.loading || entryMode !== null) return
    let active = true
    queueMicrotask(() => {
      if (active)
        setEntryMode(
          mode ?? (setup.onboarding.completed ? "review" : "first-run")
        )
    })
    return () => {
      active = false
    }
  }, [setup.loading, setup.onboarding.completed, entryMode, mode])

  if (setup.loading || entryMode === null)
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        Inspecting local setup...
      </div>
    )

  const reviewMode = entryMode === "review"
  const currentIndex = stepIndex(
    reviewMode ? reviewStep : setup.onboarding.last_step
  )
  const current = onboardingSteps[currentIndex]
  const target = setup.targets.find(
    (item) => item.target_id === setup.onboarding.selected_target_id
  )
  const canProceed = canReviewRuntimeSetup(target)
  const next = onboardingSteps[currentIndex + 1]?.id
  const previous = onboardingSteps[currentIndex - 1]?.id
  const pending = Object.keys(setup.pendingSettings).length > 0
  const canApply =
    canProceed &&
    setup.inventory?.target_id === target?.target_id &&
    Boolean(
      setup.inventory?.steps.some((step) => step.importance === "required")
    ) &&
    (!pending || setup.configCatalogReady)

  async function go(nextStep: OnboardingStepId) {
    if (reviewMode) {
      setReviewStep(nextStep)
      return
    }
    await setup.moveTo(current.id, nextStep)
  }

  async function goBack(previousStep: OnboardingStepId) {
    if (reviewMode) {
      setReviewStep(previousStep)
      return
    }
    await setup.navigateTo(previousStep)
  }

  async function apply() {
    if (await setup.complete()) setApplied(true)
  }

  const percent = reviewMode
    ? requiredSetupProgress(setup.inventory)
    : applied
      ? 100
      : currentIndex * 25

  return (
    <SidebarProvider
      defaultOpen
      style={setupSidebarStyle}
      className="desktop-shell-sidebar h-full min-h-0 overflow-hidden bg-background"
    >
      {!reviewMode ? (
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
                  {reviewMode ? "Review setup" : "Getting started"}
                </div>
              </div>
            </div>
          </SidebarHeader>
          <SidebarContent className="gap-3 px-3 pt-4">
            <SidebarGroup className="gap-2 p-0">
              <div className="flex flex-col gap-2 px-2 pb-2">
                <div className="flex items-center justify-between text-[11px] font-medium text-sidebar-foreground/70">
                  <span>{reviewMode ? "Setup status" : "Setup progress"}</span>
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
                    if (!step || setup.busy || applied) return
                    if (!reviewMode && value - 1 > currentIndex) return
                    void goBack(step.id)
                  }}
                  aria-label="Setup steps"
                >
                  <StepperNav className="w-full gap-0.5">
                    {onboardingSteps.map((step, index) => {
                      const completed =
                        setup.onboarding.completed ||
                        setup.onboarding.completed_ui_steps.some(
                          (id) => stepIndex(id) >= index
                        ) ||
                        index < currentIndex
                      const canOpen = reviewMode || index <= currentIndex
                      return (
                        <StepperItem
                          key={step.id}
                          step={index + 1}
                          disabled={!canOpen || Boolean(setup.busy) || applied}
                          data-setup-wizard-step={step.id}
                          className="relative w-full min-w-0 flex-none! items-stretch! justify-start!"
                        >
                          <StepperTrigger
                            id={`${stepperId}-tab-${index + 1}`}
                            aria-controls={`${stepperId}-panel`}
                            className="h-9 w-full min-w-0 justify-start gap-2 rounded-md px-2.5 text-left text-sm hover:bg-sidebar-accent data-[state=active]:bg-sidebar-accent data-[state=active]:font-semibold"
                          >
                            <StepperIndicator
                              className={cn(
                                "size-5 rounded-md border border-sidebar-border bg-sidebar-accent text-[10px] text-sidebar-foreground data-[state=completed]:bg-primary data-[state=completed]:text-primary-foreground"
                              )}
                            >
                              {completed && index !== currentIndex ? (
                                <Check className="size-3.5" />
                              ) : (
                                String(index + 1).padStart(2, "0")
                              )}
                            </StepperIndicator>
                            <span className="flex-1 truncate">
                              {step.title}
                            </span>
                          </StepperTrigger>
                          {index < onboardingSteps.length - 1 && (
                            <StepperSeparator
                              className={cn(
                                "pointer-events-none absolute top-[30px] -bottom-[10px] left-5 h-auto! w-px! bg-border",
                                completed && "bg-primary/40"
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
      ) : null}

      <SidebarInset className="min-w-0 overflow-hidden">
        <header className="flex h-[4.25rem] shrink-0 items-center gap-3 border-b bg-background px-4 sm:px-6">
          {!reviewMode ? (
            <>
              <SidebarTrigger />
              <Separator orientation="vertical" className="h-7" />
            </>
          ) : null}
          <div className="min-w-0 flex-1">
            <div className="text-[10px] font-semibold tracking-widest text-muted-foreground uppercase">
              {reviewMode ? "REVIEW EXISTING SETUP" : "FIRST-RUN SETUP"}
            </div>
            <div className="truncate text-sm font-semibold tracking-tight">
              {current.title}
            </div>
          </div>
          {onClose ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={onClose}
              disabled={Boolean(setup.busy)}
            >
              Close
            </Button>
          ) : null}
          {reviewMode ? (
            <Badge variant="outline">Required readiness {percent}%</Badge>
          ) : null}
          <Badge variant="secondary">
            Step {currentIndex + 1} of {onboardingSteps.length}
          </Badge>
        </header>

        {reviewMode ? (
          <Stepper
            orientation="horizontal"
            value={currentIndex + 1}
            onValueChange={(value) => {
              const step = onboardingSteps[value - 1]
              if (step && !setup.busy && !applied) setReviewStep(step.id)
            }}
            aria-label="Setup steps"
          >
            <StepperNav className="grid w-full grid-cols-2 gap-2 border-b px-4 py-3 md:grid-cols-4">
              {onboardingSteps.map((step, index) => (
                <StepperItem
                  key={step.id}
                  step={index + 1}
                  disabled={Boolean(setup.busy) || applied}
                >
                  <StepperTrigger
                    id={`${stepperId}-tab-${index + 1}`}
                    aria-controls={`${stepperId}-panel`}
                    className="flex min-w-0 justify-start gap-2 rounded-md px-2 py-1.5 text-left"
                  >
                    <StepperIndicator className="size-5 rounded-md text-[10px]">
                      {index + 1}
                    </StepperIndicator>
                    <span className="truncate text-xs">{step.title}</span>
                  </StepperTrigger>
                </StepperItem>
              ))}
            </StepperNav>
          </Stepper>
        ) : null}

        <ScrollArea className="min-h-0 flex-1 bg-muted/25">
          <div
            role="tabpanel"
            id={`${stepperId}-panel`}
            aria-labelledby={`${stepperId}-tab-${currentIndex + 1}`}
            className="mx-auto flex w-full max-w-4xl flex-col gap-5 p-4 pb-16 sm:p-6 lg:p-8"
          >
            <div className="flex flex-col gap-1">
              <span className="text-[10px] font-semibold tracking-widest text-muted-foreground uppercase">
                SETUP · {currentIndex + 1}/{onboardingSteps.length}
              </span>
              <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">
                {current.title}
              </h1>
              <p className="max-w-2xl text-sm text-muted-foreground">
                {current.description}
              </p>
            </div>

            {applied ? (
              <FinishStep
                targetName={target?.name ?? "Selected runtime"}
                ready
                requiredSteps={
                  setup.inventory?.steps.filter(
                    (step) => step.importance === "required"
                  ) ?? []
                }
              />
            ) : (
              <WizardStepContent
                current={current.id}
                setup={setup}
                target={target}
              />
            )}

            <Separator />
            <div className="sticky bottom-0 -mx-4 flex flex-wrap items-center justify-between gap-3 border-t bg-background/95 px-4 py-3 backdrop-blur-sm sm:-mx-6 sm:px-6">
              {previous && !applied ? (
                <Button
                  disabled={Boolean(setup.busy)}
                  variant="outline"
                  onClick={() => void goBack(previous)}
                >
                  <ChevronLeft /> Back
                </Button>
              ) : (
                <span />
              )}
              <div className="flex flex-wrap justify-end gap-2">
                {applied ? (
                  <Button
                    onClick={reviewMode ? (onClose ?? onComplete) : onComplete}
                  >
                    {reviewMode ? "Close setup" : "Enter Desktop"}
                  </Button>
                ) : current.id === "preferences" ? (
                  <Button
                    disabled={!canApply || Boolean(setup.busy)}
                    onClick={() => void apply()}
                  >
                    {setup.busy === "finish"
                      ? "Applying setup..."
                      : "Apply setup"}
                    <ChevronRight />
                  </Button>
                ) : (
                  <Button
                    disabled={
                      !next ||
                      (!reviewMode && !canProceed) ||
                      Boolean(setup.busy)
                    }
                    onClick={() => next && void go(next)}
                  >
                    Continue <ChevronRight />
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
