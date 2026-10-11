import { useEffect, useRef, useState } from "react"
import { getVersion } from "@tauri-apps/api/app"
import { isTauri } from "@tauri-apps/api/core"
import { Code2, Monitor } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import desktopPackage from "../../../package.json"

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
    <Card size="sm">
      <CardHeader>
        <CardTitle>About CodeMCP Desktop</CardTitle>
        <CardDescription>
          Application information for this desktop client.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted">
            <Monitor className="size-5 text-muted-foreground" />
          </span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-sm font-medium">CodeMCP Desktop</span>
            <span className="text-xs text-muted-foreground">
              Tauri desktop client
            </span>
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          aria-label="Build number"
          onClick={handleBuildTap}
          className="h-auto w-full justify-start px-3 py-2.5 text-left"
        >
          <span className="flex flex-col items-start gap-0.5">
            <span className="text-xs text-muted-foreground">Build number</span>
            <span className="text-sm font-medium">{version}</span>
          </span>
        </Button>
      </CardContent>
    </Card>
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
        <Button type="button" variant="outline" onClick={onDisable}>
          Turn off Developer Mode
        </Button>
      </CardContent>
    </Card>
  )
}
