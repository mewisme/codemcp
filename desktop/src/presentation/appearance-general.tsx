import { Monitor } from "lucide-react"

import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { DesktopControlTrack } from "@/components/ui/desktop-control-track"
import { DesktopSwitcher } from "@/components/ui/desktop-switcher"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldTitle,
} from "@/components/ui/field"
import { Separator } from "@/components/ui/separator"
import { TabsContent } from "@/components/ui/tabs"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"

import {
  DesktopMotionInteractionSettings,
  DesktopMotionSettings,
} from "../motion/controls"
import { SectionTitle } from "./appearance-fields"
import type { HeaderLayout, PresentationMode } from "./model"
import { useDesktopPresentation } from "./state"
import {
  supportsWebViewCanvasEffect,
  webviewCanvasEffects,
} from "./webview-effect-sync"

const renderModes: Array<{ id: PresentationMode; label: string }> = [
  { id: "standard", label: "Standard" },
  { id: "canvas", label: "Canvas" },
]
export function AppearanceGeneral() {
  const { preferences, update, effectiveEffect } = useDesktopPresentation()
  const canvas = preferences.mode === "canvas"
  return (
    <TabsContent value="general" className="min-w-0">
      <div className="grid min-w-0 items-start gap-4 xl:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-4">
          <Card size="sm">
            <CardHeader>
              <SectionTitle
                icon={Monitor}
                title="Display mode"
                description="Choose the presentation layer for this Desktop."
              />
            </CardHeader>
            <CardContent>
              <FieldGroup className="gap-3">
                <Field>
                  <DesktopControlTrack data-desktop-display-mode>
                    <FieldTitle
                      id="desktop-display-mode-label"
                      className="min-w-0 flex-1 truncate text-xs"
                    >
                      Desktop display mode
                    </FieldTitle>
                    <ToggleGroup
                      type="single"
                      variant="outline"
                      size="sm"
                      spacing={0}
                      aria-labelledby="desktop-display-mode-label"
                      value={preferences.mode}
                      onValueChange={(mode) => {
                        if (mode) update({ mode: mode as PresentationMode })
                      }}
                      className="ml-auto shrink-0"
                    >
                      {renderModes.map((mode) => (
                        <ToggleGroupItem
                          key={mode.id}
                          value={mode.id}
                          aria-label={mode.label}
                          className="min-w-20"
                        >
                          {mode.label}
                        </ToggleGroupItem>
                      ))}
                    </ToggleGroup>
                  </DesktopControlTrack>
                  <FieldDescription>
                    {canvas
                      ? "Canvas enables wallpaper and glass surfaces, with optional visual effects."
                      : "Standard uses the native shadcn interface without GPU effects."}
                  </FieldDescription>
                </Field>
                <Separator />
                <Field>
                  <DesktopControlTrack data-desktop-header-layout>
                    <FieldTitle
                      id="desktop-header-layout-label"
                      className="min-w-0 flex-1 truncate text-xs"
                    >
                      Desktop header layout
                    </FieldTitle>
                    <ToggleGroup
                      type="single"
                      variant="outline"
                      size="sm"
                      spacing={0}
                      aria-labelledby="desktop-header-layout-label"
                      value={preferences.headerLayout}
                      onValueChange={(headerLayout) => {
                        if (headerLayout)
                          update({
                            headerLayout: headerLayout as HeaderLayout,
                          })
                      }}
                      className="ml-auto shrink-0"
                    >
                      <ToggleGroupItem value="header" aria-label="Header">
                        Header
                      </ToggleGroupItem>
                      <ToggleGroupItem value="titlebar" aria-label="Titlebar">
                        Titlebar
                      </ToggleGroupItem>
                    </ToggleGroup>
                  </DesktopControlTrack>
                  <FieldDescription>
                    {preferences.headerLayout === "titlebar"
                      ? "Place the Desktop navigation controls in the window titlebar."
                      : "Keep a dedicated header below the window titlebar."}
                  </FieldDescription>
                </Field>
                <Separator />
                <Field>
                  <DesktopSwitcher
                    id="desktop-canvas-sync-webview"
                    label="Sync Canvas to ChatGPT"
                    checked={preferences.syncCanvasToWebView}
                    onCheckedChange={(syncCanvasToWebView) =>
                      update({ syncCanvasToWebView })
                    }
                    ariaLabel="Sync Canvas to ChatGPT WebView"
                  />
                  <FieldDescription>
                    Theme always follows CodeMCP on primary and subagent
                    WebViews. When enabled, Canvas mirrors wallpaper,
                    transparent surfaces, and supported visual effects to both
                    primary and managed-agent ChatGPT WebViews.
                  </FieldDescription>
                  {canvas && preferences.syncCanvasToWebView && (
                    <FieldDescription>
                      {effectiveEffect &&
                      !supportsWebViewCanvasEffect(effectiveEffect)
                        ? "The selected effect has no WebView companion yet; wallpaper and glass surfaces still sync."
                        : `Effect companions: ${webviewCanvasEffects.join(", ")}.`}
                    </FieldDescription>
                  )}
                </Field>
                <Separator />
                <Field>
                  <DesktopSwitcher
                    id="desktop-compact-page-header"
                    label="Compact page headers"
                    checked={preferences.compactPageHeader}
                    onCheckedChange={(compactPageHeader) =>
                      update({ compactPageHeader })
                    }
                    ariaLabel="Compact page headers"
                  />
                  <FieldDescription>
                    Reduce the height of page title headers while keeping
                    essential page information visible.
                  </FieldDescription>
                </Field>
              </FieldGroup>
            </CardContent>
          </Card>
          <DesktopMotionInteractionSettings />
        </div>
        <DesktopMotionSettings transitionsOnly />
      </div>
    </TabsContent>
  )
}
