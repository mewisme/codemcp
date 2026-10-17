import { lazy, useState } from "react"

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { DesktopRuntimeBinding } from "@/runtime/runtime-client"

import {
  DesktopAboutSection,
  DesktopDeveloperSettings,
} from "../lifecycle/developer-options"
import { DesktopNotificationSettings } from "../lifecycle/notification-settings"
import { DesktopLauncherSettings } from "../lifecycle/settings"
import { DesktopPresentationSettings } from "../presentation/controls"
import type { DesktopSetupClient } from "../setup/client"
import type { SettingsSection } from "./settings-model"

const DesktopSetupDashboard = lazy(() =>
  import("../setup/dashboard").then((module) => ({
    default: module.DesktopSetupDashboard,
  }))
)

type DesktopSettingsSection = "general" | "notifications"

export function DesktopSettingsPage({
  setupClient,
  session,
  onSelectRuntimeTarget,
  section,
  onSectionChange,
  developerModeEnabled,
  onDeveloperModeUnlock,
  onDeveloperModeDisable,
}: {
  setupClient: DesktopSetupClient
  session: DesktopRuntimeBinding | null
  onSelectRuntimeTarget: (targetId: string) => Promise<boolean>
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
        <TabsTrigger value="setup">Setup</TabsTrigger>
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
                <DesktopDeveloperSettings onDisable={onDeveloperModeDisable} />
              )}
            </div>
          </TabsContent>
          <TabsContent value="notifications">
            <DesktopNotificationSettings />
          </TabsContent>
        </Tabs>
      </TabsContent>
      <TabsContent
        forceMount
        value="setup"
        className="data-[state=inactive]:hidden"
      >
        {session ? (
          <DesktopSetupDashboard
            key={`${session.targetId}:${session.generation}:${session.runId}`}
            client={setupClient}
            session={session}
            onSelectRuntimeTarget={onSelectRuntimeTarget}
          />
        ) : (
          <div
            role="status"
            className="rounded-lg border bg-card p-4 text-sm text-muted-foreground"
          >
            Runtime session is not ready. Configuration becomes available after
            the active runtime reconnects.
          </div>
        )}
      </TabsContent>
    </Tabs>
  )
}
