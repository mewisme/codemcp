export type SettingsSection = "appearance" | "desktop" | "setup"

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
  setup: {
    label: "Setup",
    description: "Runtime configuration and readiness",
  },
}
