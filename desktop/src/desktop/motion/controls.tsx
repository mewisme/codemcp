import { Clapperboard, RotateCcw } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Slider } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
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
    ["none", "None"],
  ],
  toast: [
    ["cut-on-action", "From action"],
    ["none", "None"],
  ],
} as const

export function DesktopMotionSettings() {
  const { preferences, update, reducedMotion, active } = useDesktopMotion()

  return (
    <Card size="sm" data-desktop-motion-settings>
      <CardHeader>
        <SectionTitle
          icon={Clapperboard}
          title="Motion & interactions"
          description="Keyframery transitions for the Desktop interface, independent of Canvas effects."
        />
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline">
            {active ? "Active" : reducedMotion ? "Reduced motion" : "Off"}
          </Badge>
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
          <Field orientation="horizontal">
            <div className="flex min-w-0 flex-col gap-1">
              <FieldLabel htmlFor="desktop-ui-motion">UI animations</FieldLabel>
              <FieldDescription>
                Animate shadcn controls, navigation panels and operational state
                changes.
              </FieldDescription>
            </div>
            <Switch
              id="desktop-ui-motion"
              checked={preferences.enabled}
              onCheckedChange={(enabled) => update({ enabled })}
              aria-label="Enable UI animations"
            />
          </Field>
          {reducedMotion ? (
            <p className="text-xs text-muted-foreground" role="status">
              Motion is suspended by the system Reduce motion preference.
            </p>
          ) : null}
          <Field>
            <FieldLabel htmlFor="desktop-ui-motion-pace">
              Animation speed
            </FieldLabel>
            <FieldDescription>
              Multiplier for all Keyframery transitions. Smaller values are
              faster.
            </FieldDescription>
            <div className="flex items-center gap-3">
              <Slider
                aria-label="Animation speed"
                min={0.25}
                max={2}
                step={0.05}
                value={[preferences.pace]}
                onValueChange={(values) => {
                  if (values[0] !== undefined) update({ pace: values[0] })
                }}
                disabled={!preferences.enabled}
                className="min-w-0 flex-1"
              />
              <Input
                id="desktop-ui-motion-pace"
                aria-label="Animation speed multiplier"
                type="number"
                min={0.25}
                max={2}
                step={0.05}
                value={preferences.pace}
                disabled={!preferences.enabled}
                onChange={(event) => {
                  const pace = event.target.valueAsNumber
                  if (Number.isFinite(pace) && pace >= 0.25 && pace <= 2)
                    update({ pace })
                }}
                className="w-20"
              />
            </div>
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
          <Field orientation="horizontal">
            <div className="flex min-w-0 flex-col gap-1">
              <FieldLabel htmlFor="desktop-ui-responses">
                Interactive responses
              </FieldLabel>
              <FieldDescription>
                Animate control press, toggle and focus feedback.
              </FieldDescription>
            </div>
            <Switch
              id="desktop-ui-responses"
              aria-label="Interactive motion responses"
              checked={preferences.responses === "on"}
              onCheckedChange={(checked) =>
                update({ responses: checked ? "on" : "none" })
              }
              disabled={!preferences.enabled}
            />
          </Field>
          <Field orientation="horizontal">
            <div className="flex min-w-0 flex-col gap-1">
              <FieldLabel htmlFor="desktop-ui-icons">Animated icons</FieldLabel>
              <FieldDescription>
                Play icon-specific moves when controls are pressed.
              </FieldDescription>
            </div>
            <Switch
              id="desktop-ui-icons"
              aria-label="Animated icons"
              checked={preferences.icons}
              onCheckedChange={(icons) => update({ icons })}
              disabled={
                !preferences.enabled || preferences.responses === "none"
              }
            />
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
