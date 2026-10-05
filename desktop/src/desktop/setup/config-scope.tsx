import { useState } from "react"
import { Check, RotateCcw, Save, ShieldCheck } from "lucide-react"

import { CanonicalSettingInput } from "@/components/canonical-setting-input"
import { Alert, AlertDescription } from "@/components/ui/alert"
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
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item"
import type { SettingResult } from "@/lib/api"

import { settingsForStep } from "./model"
import type { OnboardingStepId } from "./types"

export function ConfigScopeStep({
  step,
  settings,
  loading,
  error,
  busyKey,
  onSave,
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
}) {
  const scoped = settingsForStep(settings, step)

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

  if (error) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{error}</AlertDescription>
      </Alert>
    )
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle>{scopeTitle(step)} configuration</CardTitle>
            <CardDescription>
              Every canonical key in this scope is derived from backend
              FieldSpec metadata. Defaults may be kept unchanged.
            </CardDescription>
          </div>
          <Badge variant="outline">{scoped.length} keys</Badge>
        </div>
      </CardHeader>
      <CardContent>
        {scoped.length ? (
          <ItemGroup>
            {scoped.map((item) => (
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
                onSave={onSave}
              />
            ))}
          </ItemGroup>
        ) : (
          <Alert>
            <AlertDescription>
              This canonical scope currently has no user-facing config keys.
            </AlertDescription>
          </Alert>
        )}
      </CardContent>
    </Card>
  )
}

function ConfigSettingEditor({
  item,
  busy,
  onSave,
}: {
  item: SettingResult
  busy: boolean
  onSave: (
    item: SettingResult,
    value: string,
    action?: "set" | "unset" | "rotate" | "verify"
  ) => Promise<boolean>
}) {
  const { Spec: spec } = item
  const [value, setValue] = useState(spec.Secret ? "" : item.Value)

  const dynamic = Boolean(spec.Selector)
  const derived = Boolean(spec.Derived || spec.ValueRole === "derived")
  const writable = spec.Writable && !dynamic && !derived
  const dirty = spec.Secret ? value.trim() !== "" : value !== item.Value

  async function save(action: "set" | "unset" | "rotate" | "verify" = "set") {
    const ok = await onSave(item, value, action)
    if (ok && spec.Secret) setValue("")
  }

  return (
    <Item variant="outline" className="items-start">
      <ItemContent className="min-w-0 basis-full gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <ItemTitle>{spec.Label || spec.Key}</ItemTitle>
            <ItemDescription className="line-clamp-none">
              {spec.Description || "Canonical CodeMCP setting."}
            </ItemDescription>
            <div className="mt-1 font-mono text-[11px] break-all text-muted-foreground">
              {spec.Key}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {spec.Secret ? <Badge variant="outline">Secret</Badge> : null}
            {spec.Rotatable ? (
              <Badge variant="outline">Managed rotation</Badge>
            ) : null}
            {dynamic ? <Badge variant="outline">Per resource</Badge> : null}
            {derived ? <Badge variant="outline">Derived</Badge> : null}
            {!writable && !dynamic && !derived ? (
              <Badge variant="outline">Read only</Badge>
            ) : null}
            {item.Configured !== undefined ? (
              <Badge variant={item.Configured ? "secondary" : "outline"}>
                {item.Configured ? "Configured" : "Not configured"}
              </Badge>
            ) : null}
          </div>
        </div>

        {spec.Details ? (
          <p className="text-sm text-muted-foreground">{spec.Details}</p>
        ) : null}

        {dynamic ? (
          <Alert>
            <ShieldCheck />
            <AlertDescription>
              This template is managed per{" "}
              {spec.Selector?.Resource || "resource"}. It is included in wizard
              coverage now; concrete instances are edited from their resource
              workflow after the resource exists.
            </AlertDescription>
          </Alert>
        ) : derived || !spec.Writable ? (
          <ReadOnlyValue item={item} />
        ) : (
          <Field>
            <FieldLabel>
              {spec.Secret
                ? item.Configured
                  ? "Replace credential"
                  : "Credential"
                : "Value"}
            </FieldLabel>
            <CanonicalSettingInput
              spec={spec}
              value={value}
              onChange={setValue}
            />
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
                  disabled={busy}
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
                  disabled={busy}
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
                  disabled={busy || !dirty}
                  size="sm"
                  onClick={() => void save("set")}
                >
                  <Save />
                  {busy ? "Saving..." : "Save"}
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
