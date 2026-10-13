import { Maximize2Icon } from "lucide-react"
import type { Dispatch, SetStateAction } from "react"

import { ResponsiveDialog } from "@/components/display/responsive-dialog"
import { Button } from "@/components/ui/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"

import type { MiniAppFeed } from "./stream"
import {
  type MiniAppPreferences,
  telegramNativeControls,
  toggleTelegramFullscreen,
} from "./telegram"

export function MiniAppSettings({
  settingsOpen,
  setSettingsOpen,
  nativeControls,
  preferences,
  setPreferences,
}: {
  settingsOpen: boolean
  setSettingsOpen: Dispatch<SetStateAction<boolean>>
  nativeControls: ReturnType<typeof telegramNativeControls>
  preferences: MiniAppPreferences
  setPreferences: Dispatch<SetStateAction<MiniAppPreferences>>
}) {
  return (
    <ResponsiveDialog
      open={settingsOpen}
      onOpenChange={setSettingsOpen}
      title="View settings"
      description="Presentation preferences only. No authentication data or secrets are stored."
      showCloseButton={!nativeControls.backButton}
    >
      <div className="space-y-4 pb-1">
        <SettingRow
          title="Auto-follow live"
          description="Keep the newest event in view while the stream is live."
        >
          <Switch
            checked={preferences.autoFollow}
            onCheckedChange={(checked) =>
              setPreferences((value) => ({ ...value, autoFollow: checked }))
            }
          />
        </SettingRow>
        <SettingRow title="Density" description="Controls row spacing only.">
          <Select
            value={preferences.density}
            onValueChange={(density) =>
              setPreferences((value) => ({
                ...value,
                density: density as MiniAppPreferences["density"],
              }))
            }
          >
            <SelectTrigger size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="comfortable">Comfortable</SelectItem>
              <SelectItem value="compact">Compact</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingRow
          title="Default tab"
          description="Used the next time the Mini App opens."
        >
          <Select
            value={preferences.defaultFeed}
            onValueChange={(defaultFeed) =>
              setPreferences((value) => ({
                ...value,
                defaultFeed: defaultFeed as MiniAppFeed,
              }))
            }
          >
            <SelectTrigger size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="runtime">Runtime</SelectItem>
              <SelectItem value="executions">Commands</SelectItem>
              <SelectItem value="tools">Tool calls</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>
        <Button
          variant="outline"
          className="w-full"
          onClick={toggleTelegramFullscreen}
        >
          <Maximize2Icon /> Toggle fullscreen
        </Button>
      </div>
    </ResponsiveDialog>
  )
}

function SettingRow({
  title,
  description,
  children,
}: {
  title: string
  description: string
  children: React.ReactNode
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0">
        <div className="text-sm font-medium">{title}</div>
        <div className="mt-0.5 text-xs text-muted-foreground">
          {description}
        </div>
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}
