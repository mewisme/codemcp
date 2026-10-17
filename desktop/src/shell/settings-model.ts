export type SettingsSection = "appearance" | "desktop"

export const settingsSections: Record<
  SettingsSection,
  { label: string; description: string }
> = {
  appearance: {
    label: "Appearance",
    description: "Make the workspace your own",
  },
  desktop: {
    label: "Desktop",
    description: "Launcher, notifications and window preferences",
  },
}
