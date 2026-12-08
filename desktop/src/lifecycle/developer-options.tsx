import { getVersion } from "@tauri-apps/api/app"
import { isTauri } from "@tauri-apps/api/core"
import { Code2, Download, RefreshCcw } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"

import desktopPackage from "../../package.json"
import { downloadDiagnostics } from "../diagnostics/export"
import { DesktopAppIcon } from "../shell/app-icon"
import { useDesktopDeveloperMode } from "./developer-mode"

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
  onDisable?: () => void
}) {
  const { profile, save, refresh, loaded } = useDesktopDeveloperMode()
  const [mode, setMode] = useState<"auto" | "manual">("auto")
  const [distribution, setDistribution] = useState("")
  const [sourceDir, setSourceDir] = useState("")
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    // Synchronize native profile changes after the effect has registered.
    // The source fields remain controlled while the operator edits a draft.
    queueMicrotask(() => {
      setMode(profile.mode)
      setDistribution(profile.distribution ?? "")
      setSourceDir(profile.source_dir ?? "")
    })
  }, [profile])

  async function persist(
    nextMode: "auto" | "manual",
    nextDistribution = distribution,
    nextSourceDir = sourceDir
  ) {
    if (busy) return
    setBusy(true)
    try {
      await save({
        enabled: true,
        mode: nextMode,
        distribution:
          nextMode === "manual"
            ? nextDistribution.trim() || undefined
            : undefined,
        source_dir:
          nextMode === "manual" ? nextSourceDir.trim() || undefined : undefined,
      })
    } catch (error) {
      toast.error("Developer profile update failed", {
        description: String(error),
      })
    } finally {
      setBusy(false)
    }
  }

  async function detect() {
    if (busy) return
    setBusy(true)
    try {
      // Auto mode triggers native rediscovery; manual mode revalidates its saved source.
      if (mode === "auto") await save({ enabled: true, mode: "auto" })
      else
        await save({
          enabled: true,
          mode,
          distribution: distribution.trim() || undefined,
          source_dir: sourceDir.trim() || undefined,
        })
      await refresh()
    } catch (error) {
      toast.error("Developer source verification failed", {
        description: String(error),
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Code2 className="size-4" />
          Developer options
        </CardTitle>
        <CardDescription>
          Native launcher development source and diagnostics. Restart is only
          available when the native profile verifies the source.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col items-start gap-3">
        <p className="text-sm text-muted-foreground">
          Developer mode is enabled for this desktop client.
        </p>
        <FieldGroup>
          <Field>
            <FieldLabel>Source discovery</FieldLabel>
            <ToggleGroup
              type="single"
              value={mode}
              disabled={busy || !loaded}
              onValueChange={(value) => {
                if (value !== "auto" && value !== "manual") return
                setMode(value)
                // Manual is a draft until the user supplies both fields.
                // Persisting an incomplete manual profile would reject and
                // force this form back to Auto before it can be filled out.
                if (value === "auto") void persist("auto")
              }}
              variant="outline"
              spacing={0}
              aria-label="Source discovery"
            >
              <ToggleGroupItem value="auto">Automatic</ToggleGroupItem>
              <ToggleGroupItem value="manual">Manual</ToggleGroupItem>
            </ToggleGroup>
            <FieldDescription>
              Automatic detection finds this checkout for the selected Windows
              or WSL runtime. Manual paths are validated by the native launcher.
            </FieldDescription>
          </Field>
          {mode === "manual" && (
            <>
              <Field>
                <FieldLabel htmlFor="desktop-dev-distribution">
                  WSL distribution (empty for native Windows)
                </FieldLabel>
                <Input
                  id="desktop-dev-distribution"
                  value={distribution}
                  disabled={busy}
                  onChange={(event) => setDistribution(event.target.value)}
                  placeholder="Ubuntu"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="desktop-dev-source">
                  Source directory (Windows path, or inside WSL)
                </FieldLabel>
                <Input
                  id="desktop-dev-source"
                  value={sourceDir}
                  disabled={busy}
                  onChange={(event) => setSourceDir(event.target.value)}
                  placeholder="C:\src\codemcp"
                />
              </Field>
              <Button
                disabled={busy || !sourceDir.trim()}
                variant="outline"
                onClick={() => void persist("manual")}
              >
                Save and verify source
              </Button>
            </>
          )}
          <Field>
            <FieldLabel>Native source status</FieldLabel>
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                variant={
                  profile.verified && profile.enabled ? "secondary" : "outline"
                }
              >
                {!loaded
                  ? "Checking"
                  : profile.verified && profile.enabled
                    ? "Verified"
                    : "Unavailable"}
              </Badge>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void detect()}
              >
                <RefreshCcw data-icon="inline-start" />
                {mode === "auto" ? "Re-detect" : "Re-verify"}
              </Button>
            </div>
            {profile.distribution && (
              <FieldDescription>
                Distribution: {profile.distribution}
              </FieldDescription>
            )}
            {profile.source_dir && (
              <FieldDescription>Source: {profile.source_dir}</FieldDescription>
            )}
            {profile.reason && (
              <FieldDescription role="status">
                {profile.reason}
              </FieldDescription>
            )}
          </Field>
        </FieldGroup>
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
        {onDisable && (
          <Button type="button" variant="outline" onClick={onDisable}>
            Turn off Developer Mode
          </Button>
        )}
      </CardContent>
    </Card>
  )
}
