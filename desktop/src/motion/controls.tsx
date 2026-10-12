import { Clapperboard, RotateCcw } from "lucide-react"

import { StatusBadge } from "@/components/display/status-badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { DesktopScrubber } from "@/components/ui/desktop-scrubber"
import { DesktopSwitcher } from "@/components/ui/desktop-switcher"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"

import { SectionTitle } from "../presentation/appearance-fields"
import { defaultDesktopMotion, type DesktopMotionPreferences } from "./model"
import { useDesktopMotion } from "./state"

const styles = {
  dialog: [
    ["rack-focus", "Rack focus"],
    ["punch-in", "Punch in"],
    ["fade", "Fade"],
    ["none", "None"],
  ],
  sheet: [
    ["slide", "Slide"],
    ["slide-sink", "Slide & sink"],
    ["fade", "Fade"],
    ["none", "None"],
  ],
  drawer: [
    ["slide-sink", "Slide & sink"],
    ["none", "None"],
  ],
  tabs: [
    ["fade", "Fade"],
    ["j-cut", "J-cut"],
    ["whip", "Whip"],
  ],
  toast: [
    ["cut-on-action", "From action"],
    ["none", "None"],
  ],
} as const

/** Short-lived interaction controls live beneath Display mode so the General
 * settings columns do not leave an empty half-page beside the transition list. */
export function DesktopMotionInteractionSettings() {
  const { preferences, update, reducedMotion, active } = useDesktopMotion()

  return (
    <Card size="sm" data-desktop-motion-interactions>
      <CardHeader>
        <SectionTitle
          icon={Clapperboard}
          title="Motion & interactions"
          description="Animate Desktop controls and feedback."
        />
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge
            tone={active ? "success" : reducedMotion ? "info" : "neutral"}
          >
            {active ? "Active" : reducedMotion ? "Reduced motion" : "Off"}
          </StatusBadge>
          <Button
            size="sm"
            variant="outline"
            aria-label="Reset motion settings"
            onClick={() => update({ ...defaultDesktopMotion })}
          >
            <RotateCcw data-icon="inline-start" />
            Reset
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        <FieldGroup className="gap-5">
          <Field>
            <DesktopSwitcher
              id="desktop-ui-motion"
              label="UI animations"
              checked={preferences.enabled}
              onCheckedChange={(enabled) => update({ enabled })}
              ariaLabel="Enable UI animations"
            />
            <FieldDescription>
              Animate shadcn controls, navigation panels and operational state
              changes.
            </FieldDescription>
          </Field>
          {reducedMotion ? (
            <p className="text-xs text-muted-foreground" role="status">
              Motion is suspended by the system Reduce motion preference.
            </p>
          ) : null}
          <Field>
            <DesktopSwitcher
              id="desktop-ui-responses"
              label="Interactive responses"
              ariaLabel="Interactive motion responses"
              checked={preferences.responses === "on"}
              onCheckedChange={(checked) =>
                update({ responses: checked ? "on" : "none" })
              }
              disabled={!preferences.enabled}
            />
            <FieldDescription>
              Animate control press, toggle and focus feedback.
            </FieldDescription>
          </Field>
          <Field>
            <DesktopSwitcher
              id="desktop-ui-icons"
              label="Animated icons"
              checked={preferences.icons}
              onCheckedChange={(icons) => update({ icons })}
              disabled={
                !preferences.enabled || preferences.responses === "none"
              }
            />
            <FieldDescription>
              Play icon-specific moves when controls are pressed.
            </FieldDescription>
          </Field>
          <p className="text-xs text-muted-foreground">
            Motion is shared by Standard and Canvas modes. Live logs, GPU
            surfaces and long scrolling lists use static transitions to preserve
            responsiveness.
          </p>
        </FieldGroup>
      </CardContent>
    </Card>
  )
}

export function DesktopMotionSettings({
  transitionsOnly = false,
}: {
  transitionsOnly?: boolean
} = {}) {
  const { preferences, update } = useDesktopMotion()

  return (
    <>
      {!transitionsOnly ? <DesktopMotionInteractionSettings /> : null}
      <Card size="sm" data-desktop-motion-settings>
        <CardHeader>
          <SectionTitle
            icon={Clapperboard}
            title="Timing & transitions"
            description="Keyframery transitions for dialogs, panels and notifications."
          />
        </CardHeader>
        <CardContent>
          <FieldGroup className="gap-5">
            <Field>
              <DesktopScrubber
                id="desktop-ui-motion-pace"
                label="Animation speed"
                min={0.25}
                max={2}
                step={0.05}
                value={preferences.pace}
                onValueChange={(pace) => update({ pace })}
                suffix="×"
                disabled={!preferences.enabled}
              />
              <FieldDescription>
                Multiplier for all Keyframery transitions. Smaller values are
                faster.
              </FieldDescription>
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              {(["dialog", "sheet", "drawer", "tabs", "toast"] as const).map(
                (key) => (
                  <Field key={key}>
                    <FieldLabel htmlFor={`desktop-ui-motion-${key}`}>
                      {key === "dialog"
                        ? "Dialogs"
                        : key === "sheet"
                          ? "Sheets"
                          : key === "drawer"
                            ? "Drawers"
                            : key === "tabs"
                              ? "Tabs"
                              : "Toasts"}
                    </FieldLabel>
                    <Select
                      value={preferences[key]}
                      onValueChange={(selected) =>
                        update({
                          [key]: selected,
                        } as Partial<DesktopMotionPreferences>)
                      }
                      disabled={!preferences.enabled}
                    >
                      <SelectTrigger
                        id={`desktop-ui-motion-${key}`}
                        className="w-full"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {styles[key].map(([value, label]) => (
                            <SelectItem key={value} value={value}>
                              {label}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </Field>
                )
              )}
            </div>
          </FieldGroup>
        </CardContent>
      </Card>
    </>
  )
}
