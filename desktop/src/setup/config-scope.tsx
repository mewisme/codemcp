import { Check, ChevronLeft, ChevronRight, RotateCcw, Save } from "lucide-react"
import { useId, useRef, useState } from "react"
import { toast } from "sonner"

import { StatusBadge } from "@/components/display/status-badge"
import { CanonicalSettingInput } from "@/components/settings/canonical-setting-input"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ButtonGroup } from "@/components/ui/button-group"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item"
import type { SettingResult } from "@/lib/api-types"

import { configGroup, settingsForStep } from "./model"
import type { OnboardingStepId } from "./types"
import { useSetupErrorToast } from "./use-setup-error-toast"

export function ConfigScopeStep({
  step,
  settings,
  loading,
  error,
  busyKey,
  onSave,
  pendingSettings = {},
  deferred = false,
  onRetry,
  editable = true,
  availability = "ready",
}: {
  step: OnboardingStepId
  settings: SettingResult[]
  loading: boolean
  error: string
  busyKey: string
  onSave: (
    item: SettingResult,
    value: string,
    action?: "set" | "unset" | "rotate" | "verify"
  ) => Promise<boolean>
  pendingSettings?: Record<string, { value: string; action: string }>
  deferred?: boolean
  onRetry?: () => void
  editable?: boolean
  availability?: "ready" | "no-target" | "offline"
}) {
  useSetupErrorToast(`desktop-setup-config-${step}`, deferred ? error : "")
  const scoped = settingsForStep(settings, step)
  const groups = Array.from(
    new Set(scoped.map((item) => configGroup(item.Spec.Key)))
  )
  const [page, setPage] = useState(0)
  const activePage = Math.min(page, Math.max(0, groups.length - 1))
  const visible = scoped.filter(
    (item) => configGroup(item.Spec.Key) === groups[activePage]
  )

  if (loading) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Canonical configuration</CardTitle>
          <CardDescription>
            Loading the complete config inventory from the selected runtime.
          </CardDescription>
        </CardHeader>
      </Card>
    )
  }

  if (error || availability !== "ready") {
    const noTarget = availability === "no-target"
    const offline = availability === "offline"
    return (
      <Card size="sm" role="alert" className="min-w-0">
        <CardHeader>
          <CardTitle>
            {noTarget
              ? "Select a runtime target"
              : offline
                ? "Runtime session unavailable"
                : "Configuration unavailable"}
          </CardTitle>
          <CardDescription className="break-words">
            {error ||
              (noTarget
                ? "Select a runtime target to load its configuration."
                : "The selected runtime is reconnecting. Configuration will reload after the session is ready.")}
          </CardDescription>
        </CardHeader>
        {onRetry && !offline && !noTarget ? (
          <CardContent>
            <Button size="sm" variant="outline" onClick={onRetry}>
              <RotateCcw /> Retry configuration
            </Button>
          </CardContent>
        ) : null}
      </Card>
    )
  }

  return (
    <Card size="sm" className="gap-3">
      <CardHeader className="pb-1">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle>{scopeTitle(step)} configuration</CardTitle>
            <CardDescription>
              Every canonical key in this scope is derived from backend
              FieldSpec metadata.{" "}
              {deferred
                ? "Stage changes here; they are applied only after you confirm setup."
                : "Defaults may be kept unchanged."}
            </CardDescription>
          </div>
          <Badge variant="outline">
            {scoped.length} keys · {groups.length} groups
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {groups.length > 1 ? (
          <div className="flex flex-wrap items-center gap-2 border-b pb-3">
            <Button
              size="icon-sm"
              variant="outline"
              aria-label="Previous config group"
              disabled={activePage === 0}
              onClick={() => setPage(activePage - 1)}
            >
              <ChevronLeft />
            </Button>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium">{groups[activePage]}</div>
              <div className="text-xs text-muted-foreground">
                Group {activePage + 1} of {groups.length} · {visible.length}{" "}
                keys
              </div>
            </div>
            <Button
              size="icon-sm"
              variant="outline"
              aria-label="Next config group"
              disabled={activePage === groups.length - 1}
              onClick={() => setPage(activePage + 1)}
            >
              <ChevronRight />
            </Button>
          </div>
        ) : null}
        {scoped.length ? (
          <ItemGroup className="gap-2">
            {visible.map((item) => (
              <ConfigSettingEditor
                key={
                  item.Spec.Key +
                  ":" +
                  item.Value +
                  ":" +
                  String(item.Configured)
                }
                item={item}
                busy={busyKey === item.Spec.Key}
                disabled={!editable || Boolean(busyKey)}
                onSave={onSave}
                deferred={deferred}
                pending={pendingSettings[item.Spec.Key]}
              />
            ))}
          </ItemGroup>
        ) : (
          <p className="text-sm text-muted-foreground">
            This canonical scope currently has no user-facing config keys.
          </p>
        )}
      </CardContent>
    </Card>
  )
}

function ConfigSettingEditor({
  item,
  busy,
  disabled,
  onSave,
  deferred,
  pending,
}: {
  item: SettingResult
  busy: boolean
  disabled: boolean
  onSave: (
    item: SettingResult,
    value: string,
    action?: "set" | "unset" | "rotate" | "verify"
  ) => Promise<boolean>
  deferred: boolean
  pending?: { value: string; action: string }
}) {
  const { Spec: spec } = item
  const inputId = useId()
  const secretInput = useRef<HTMLInputElement>(null)
  const [secretEntered, setSecretEntered] = useState(false)
  const [value, setValue] = useState(
    spec.Secret ? "" : (pending?.value ?? item.Value)
  )

  const dynamic = Boolean(spec.Selector)
  const derived = Boolean(spec.Derived || spec.ValueRole === "derived")
  const writable = spec.Writable && !dynamic && !derived
  const dirty = spec.Secret
    ? deferred
      ? value.trim() !== ""
      : secretEntered
    : value !== item.Value

  async function save(action: "set" | "unset" | "rotate" | "verify" = "set") {
    if (busy || disabled) return
    const submitted =
      spec.Secret && !deferred ? (secretInput.current?.value ?? "") : value
    let ok: boolean
    try {
      ok = await onSave(item, submitted, action)
    } finally {
      if (spec.Secret && !deferred) {
        if (secretInput.current) secretInput.current.value = ""
        setSecretEntered(false)
      }
    }
    if (ok) {
      if (spec.Secret) setValue("")
      toast.success(
        deferred ? "Configuration change staged" : "Configuration updated"
      )
    }
  }

  return (
    <Item variant="outline" className="items-start px-3 py-2">
      <ItemContent className="min-w-0 basis-full gap-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <ItemTitle>{spec.Label || spec.Key}</ItemTitle>
            <ItemDescription className="line-clamp-2">
              {spec.Description || "Canonical CodeMCP setting."}
            </ItemDescription>
            <div className="font-mono text-[11px] break-all text-muted-foreground">
              {spec.Key}
            </div>
          </div>
          <div className="flex flex-wrap gap-1">
            {spec.Secret ? <Badge variant="outline">Secret</Badge> : null}
            {pending ? (
              <StatusBadge tone="warn">Pending apply</StatusBadge>
            ) : null}
            {spec.Rotatable ? (
              <Badge variant="outline">Managed rotation</Badge>
            ) : null}
            {dynamic ? <Badge variant="outline">Per resource</Badge> : null}
            {derived ? <Badge variant="outline">Derived</Badge> : null}
            {!writable && !dynamic && !derived ? (
              <Badge variant="outline">Read only</Badge>
            ) : null}
            {item.Configured !== undefined ? (
              <StatusBadge tone={item.Configured ? "success" : "warn"}>
                {item.Configured ? "Configured" : "Not configured"}
              </StatusBadge>
            ) : null}
          </div>
        </div>

        {spec.Details ? (
          <p className="text-sm text-muted-foreground">{spec.Details}</p>
        ) : null}

        {dynamic ? (
          <p className="text-sm text-muted-foreground">
            This template is managed per {spec.Selector?.Resource || "resource"}
            . It is included in wizard coverage now; concrete instances are
            edited from their resource workflow after the resource exists.
          </p>
        ) : derived || !spec.Writable ? (
          <ReadOnlyValue item={item} />
        ) : (
          <Field>
            <FieldLabel htmlFor={inputId}>
              {spec.Secret
                ? item.Configured
                  ? "Replace credential"
                  : "Credential"
                : "Value"}
            </FieldLabel>
            {spec.Secret && !deferred ? (
              <Input
                id={inputId}
                type="password"
                autoComplete="off"
                defaultValue=""
                ref={secretInput}
                disabled={disabled}
                placeholder="Enter replacement secret"
                onInput={(event) =>
                  setSecretEntered(event.currentTarget.value.trim().length > 0)
                }
              />
            ) : (
              <CanonicalSettingInput
                spec={spec}
                id={inputId}
                value={value}
                onChange={setValue}
                disabled={disabled}
              />
            )}
            {spec.Guidance ? (
              <FieldDescription>{spec.Guidance}</FieldDescription>
            ) : null}
          </Field>
        )}

        {!dynamic && !derived ? (
          <div className="flex flex-wrap justify-end gap-2">
            <ButtonGroup>
              {spec.Clearable ? (
                <Button
                  disabled={busy || disabled || !writable}
                  size="sm"
                  variant="outline"
                  onClick={() => void save("unset")}
                >
                  <RotateCcw />
                  Clear
                </Button>
              ) : null}
              {spec.Verifiable ? (
                <Button
                  disabled={busy || disabled}
                  size="sm"
                  variant="outline"
                  onClick={() => void save("verify")}
                >
                  <Check />
                  Verify
                </Button>
              ) : null}
              {writable ? (
                <Button
                  disabled={busy || disabled || !dirty}
                  size="sm"
                  onClick={() => void save("set")}
                >
                  <Save />
                  {busy ? "Saving..." : deferred ? "Stage change" : "Save"}
                </Button>
              ) : null}
              {spec.Rotatable ? (
                <Button
                  disabled={busy || disabled || !writable}
                  size="sm"
                  variant="outline"
                  onClick={() => void save("rotate")}
                >
                  <RotateCcw /> Rotate
                </Button>
              ) : null}
            </ButtonGroup>
          </div>
        ) : null}
      </ItemContent>
    </Item>
  )
}

function ReadOnlyValue({ item }: { item: SettingResult }) {
  const value = item.Spec.Secret
    ? item.Configured
      ? "Configured"
      : "Not configured"
    : item.Value || "No value"

  return (
    <div className="rounded-lg border bg-muted/30 px-3 py-2 text-sm">
      {value}
    </div>
  )
}

function scopeTitle(step: OnboardingStepId) {
  switch (step) {
    case "runtime":
      return "Runtime"
    case "access":
      return "Access"
    case "shell":
      return "Shell"
    case "integrations":
      return "Integrations"
    case "tunnel":
      return "Tunnel"
    default:
      return "CodeMCP"
  }
}
