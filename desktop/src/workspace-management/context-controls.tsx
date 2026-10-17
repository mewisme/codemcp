import { useState } from "react"

import { JsonViewer } from "@/components/display/json-viewer"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Progress } from "@/components/ui/progress"

import {
  defaultProjectContextOptions,
  type ProjectContextOptions,
} from "./client"

function contextSummary(value: unknown) {
  if (!value || typeof value !== "object") return null
  const result = value as {
    summary?: {
      instruction_bytes?: number
      memory_bytes?: number
      rules?: number
      skills?: number
      memory_files?: Array<{ path: string; truncated: boolean }>
    }
    instruction_context?: {
      instruction_truncated?: boolean
      integration_diagnostics?: Array<{
        id: string
        state: string
        message: string
      }>
      instruction_budget?: Array<{
        title: string
        included: boolean
        truncated?: boolean
      }>
    }
  }
  const warnings = [
    ...(result.instruction_context?.instruction_truncated
      ? ["Instruction preview was truncated by the requested byte budget."]
      : []),
    ...(result.instruction_context?.integration_diagnostics ?? [])
      .filter((item) => item.state !== "ready")
      .map((item) => `${item.id}: ${item.message || item.state}`),
    ...(result.instruction_context?.instruction_budget ?? [])
      .filter((item) => !item.included || item.truncated)
      .map(
        (item) =>
          `${item.title}: ${item.truncated ? "truncated" : "excluded by context budget"}`
      ),
    ...(result.summary?.memory_files ?? [])
      .filter((file) => file.truncated)
      .map((file) => `Memory file truncated: ${file.path}`),
  ]
  return { summary: result.summary, warnings }
}

export function WorkspaceContextControls({
  value,
  loading,
  progress,
  onRead,
  onCancel,
}: {
  value: unknown
  loading: boolean
  progress: number | null
  onRead: (options: ProjectContextOptions) => void
  onCancel: () => void
}) {
  const [options, setOptions] = useState<ProjectContextOptions>({
    ...defaultProjectContextOptions,
  })
  const [previewOptions, setPreviewOptions] = useState("")
  const currentOptions = JSON.stringify(options)
  const summary = contextSummary(value)
  return (
    <section
      className="flex min-w-0 flex-col gap-3"
      aria-label="Project context preview"
    >
      <p className="text-xs text-muted-foreground">
        Build a bounded Go-owned project context preview. Paths are resolved
        inside this registered workspace on the selected runtime.
      </p>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <label className="flex min-w-0 flex-col gap-1 text-xs">
          Project subdirectory
          <Input
            aria-label="Project context subdirectory"
            value={options.Path ?? ""}
            disabled={loading}
            placeholder="Workspace root (default)"
            onChange={(event) =>
              setOptions((current) => ({
                ...current,
                Path: event.target.value,
              }))
            }
          />
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-xs">
          Memory search
          <Input
            aria-label="Project context memory query"
            value={options.MemoryQuery ?? ""}
            disabled={loading}
            placeholder="Optional query"
            onChange={(event) =>
              setOptions((current) => ({
                ...current,
                MemoryQuery: event.target.value,
              }))
            }
          />
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-xs">
          Maximum instruction bytes
          <Input
            type="number"
            min={1}
            max={1000000}
            aria-label="Maximum context instruction bytes"
            value={options.MaxInstructionBytes ?? 65536}
            disabled={loading}
            onChange={(event) =>
              setOptions((current) => ({
                ...current,
                MaxInstructionBytes: Number(event.target.value),
              }))
            }
          />
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-xs">
          Maximum section lines
          <Input
            type="number"
            min={1}
            max={5000}
            aria-label="Maximum context lines per section"
            value={options.MaxLinesPerSection ?? 200}
            disabled={loading}
            onChange={(event) =>
              setOptions((current) => ({
                ...current,
                MaxLinesPerSection: Number(event.target.value),
              }))
            }
          />
        </label>
      </div>
      <div className="flex flex-wrap gap-3">
        {(
          [
            ["IncludeGit", "Git"],
            ["IncludeMemory", "Memory"],
            ["IncludeSkills", "Skills"],
          ] as const
        ).map(([key, label]) => (
          <label key={key} className="flex items-center gap-2 text-xs">
            <Checkbox
              checked={options[key] === true}
              disabled={loading}
              onCheckedChange={(checked) =>
                setOptions((current) => ({
                  ...current,
                  [key]: checked === true,
                }))
              }
            />
            Include {label}
          </label>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={
            loading ||
            !Number.isSafeInteger(options.MaxInstructionBytes) ||
            (options.MaxInstructionBytes ?? 0) < 1 ||
            (options.MaxInstructionBytes ?? 0) > 1000000 ||
            !Number.isSafeInteger(options.MaxLinesPerSection) ||
            (options.MaxLinesPerSection ?? 0) < 1 ||
            (options.MaxLinesPerSection ?? 0) > 5000
          }
          onClick={() => {
            setPreviewOptions(currentOptions)
            onRead({ ...options })
          }}
        >
          Build context
        </Button>
        {loading && (
          <Button variant="ghost" size="sm" onClick={onCancel}>
            Cancel transfer
          </Button>
        )}
      </div>
      {loading && (
        <div
          role="status"
          className="flex flex-col gap-2 text-xs text-muted-foreground"
        >
          {progress === null
            ? "Building context on the runtime…"
            : `Receiving context · ${progress}%`}
          {progress !== null && (
            <Progress value={progress} aria-label="Context transfer progress" />
          )}
        </div>
      )}
      {value !== null && value !== undefined && (
        <div data-workspace-context className="min-w-0">
          {previewOptions !== currentOptions && (
            <p role="status" className="text-xs text-muted-foreground">
              Preview uses previous options. Build context again to apply
              changes.
            </p>
          )}
          {summary?.summary && (
            <p className="text-xs text-muted-foreground">
              Instructions: {summary.summary.instruction_bytes ?? "unknown"}{" "}
              bytes · Memory: {summary.summary.memory_bytes ?? "unknown"} bytes
              · Rules: {summary.summary.rules ?? "unknown"} · Skills:{" "}
              {summary.summary.skills ?? "unknown"}
            </p>
          )}
          {summary?.warnings.map((warning, index) => (
            <p
              role="status"
              key={index}
              className="text-xs text-amber-600 dark:text-amber-400"
            >
              {warning}
            </p>
          ))}
          <JsonViewer value={value} />
        </div>
      )}
    </section>
  )
}
