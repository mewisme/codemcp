import { getVersion } from "@tauri-apps/api/app"
import { isTauri } from "@tauri-apps/api/core"
import { Code2, Download } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"

import desktopPackage from "../../package.json"
import { downloadDiagnostics } from "../diagnostics/export"
import { DesktopAppIcon } from "../shell/app-icon"

const REQUIRED_TAPS = 7
const MAX_TAP_INTERVAL_MS = 2000

export function DesktopAboutSection({
  developerModeEnabled,
  onUnlock,
}: {
  developerModeEnabled: boolean
  onUnlock: () => void
}) {
  const [version, setVersion] = useState(desktopPackage.version)
  const taps = useRef({ count: 0, lastAt: 0 })

  useEffect(() => {
    if (!isTauri()) return
    let active = true
    void getVersion()
      .then((value) => {
        if (active) setVersion(value)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])

  function handleBuildTap() {
    if (developerModeEnabled) return

    const now = Date.now()
    const count =
      now - taps.current.lastAt <= MAX_TAP_INTERVAL_MS
        ? taps.current.count + 1
        : 1
    taps.current = { count, lastAt: now }
    if (count < REQUIRED_TAPS) return

    taps.current = { count: 0, lastAt: 0 }
    onUnlock()
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted">
          <DesktopAppIcon className="size-6 object-contain" />
        </span>
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-sm font-medium">CodeMCP Desktop</span>
          <span className="text-xs text-muted-foreground">
            Native desktop client · Tauri v2
          </span>
        </div>
      </div>
      <button
        type="button"
        aria-label="Build number"
        onClick={handleBuildTap}
        className="ml-auto flex shrink-0 flex-col items-end gap-0.5 rounded-md px-2 py-1.5 text-right transition-colors select-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <span className="text-xs text-muted-foreground">Build number</span>
        <span className="text-sm font-medium tabular-nums">{version}</span>
      </button>
    </div>
  )
}

export function DesktopDeveloperSettings({
  onDisable,
}: {
  onDisable: () => void
}) {
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Code2 className="size-4" />
          Developer options
        </CardTitle>
        <CardDescription>
          Desktop-only development and diagnostics. These options do not change
          the CodeMCP Go runtime configuration.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col items-start gap-3">
        <p className="text-sm text-muted-foreground">
          Developer mode is enabled for this desktop client.
        </p>
        <div className="flex w-full flex-col gap-2">
          <div className="text-sm font-medium">Diagnostics</div>
          <p className="text-xs text-muted-foreground">
            Keeps a limited two-minute in-memory history across registered
            Desktop diagnostic sources. WebView2 geometry is the first source;
            more subsystems can be added without changing the export format.
            Only numeric and boolean metadata is recorded, never chat content,
            URLs or credentials. Nothing is saved until you export.
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              try {
                downloadDiagnostics()
              } catch {
                toast.error("Unable to export diagnostics")
              }
            }}
          >
            <Download />
            Export Diagnostics
          </Button>
        </div>
        <Button type="button" variant="outline" onClick={onDisable}>
          Turn off Developer Mode
        </Button>
      </CardContent>
    </Card>
  )
}
