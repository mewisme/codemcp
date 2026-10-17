import { useState } from "react"

import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"

import { DesktopAboutSection } from "../lifecycle/developer-options"
import { DesktopNotificationSettings } from "../lifecycle/notification-settings"
import { DesktopLauncherSettings } from "../lifecycle/settings"
import { DesktopPresentationSettings } from "../presentation/controls"
import type { SettingsSection } from "./settings-model"

type DesktopSettingsSection = "general" | "notifications"

export function DesktopSettingsPage({
  section,
  onSectionChange,
  developerModeEnabled,
  onDeveloperModeUnlock,
  onDeveloperModeDisable,
}: {
  section: SettingsSection
  onSectionChange: (section: SettingsSection) => void
  developerModeEnabled: boolean
  onDeveloperModeUnlock: () => void
  onDeveloperModeDisable: () => void
}) {
  const [desktopSection, setDesktopSection] =
    useState<DesktopSettingsSection>("general")

  return (
    <Tabs
      value={section}
      onValueChange={(value) => onSectionChange(value as SettingsSection)}
      className="min-h-full min-w-0 gap-4"
    >
      <TabsList
        variant="line"
        aria-label="Settings sections"
        className="h-auto max-w-full flex-wrap justify-start gap-3"
      >
        <TabsTrigger value="appearance">Appearance</TabsTrigger>
        <TabsTrigger value="desktop">Desktop</TabsTrigger>
      </TabsList>
      <TabsContent value="appearance">
        <DesktopPresentationSettings />
      </TabsContent>
      <TabsContent value="desktop">
        <Tabs
          value={desktopSection}
          onValueChange={(value) =>
            setDesktopSection(value as DesktopSettingsSection)
          }
          className="min-w-0 gap-4"
        >
          <TabsList
            variant="line"
            aria-label="Desktop sections"
            className="h-9 max-w-full justify-start gap-1"
          >
            <TabsTrigger value="general" className="px-3">
              General
            </TabsTrigger>
            <TabsTrigger value="notifications" className="px-3">
              Notifications
            </TabsTrigger>
          </TabsList>
          <TabsContent value="general">
            <div className="flex flex-col gap-4">
              <DesktopLauncherSettings
                footer={
                  <DesktopAboutSection
                    developerModeEnabled={developerModeEnabled}
                    onUnlock={onDeveloperModeUnlock}
                  />
                }
              />
              {developerModeEnabled && (
                <Button
                  variant="outline"
                  size="sm"
                  className="self-start"
                  onClick={onDeveloperModeDisable}
                >
                  Disable Developer Mode
                </Button>
              )}
            </div>
          </TabsContent>
          <TabsContent value="notifications">
            <DesktopNotificationSettings />
          </TabsContent>
        </Tabs>
      </TabsContent>
    </Tabs>
  )
}
