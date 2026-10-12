import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import type { SettingFieldSpec } from "@/lib/api-types"

export function CanonicalSettingInput({
  spec,
  value,
  onChange,
  id,
  disabled: externallyDisabled = false,
}: {
  spec: SettingFieldSpec
  value: string
  onChange: (value: string) => void
  id?: string
  disabled?: boolean
}) {
  const disabled = externallyDisabled || !spec.Writable

  if (spec.Kind === "bool") {
    const checked = value.trim().toLowerCase() === "true"
    return (
      <div className="flex items-center gap-3 rounded-lg border p-3">
        <Switch
          id={id}
          checked={checked}
          disabled={disabled}
          onCheckedChange={(next) => onChange(String(next))}
        />
        <span className="text-sm text-muted-foreground">
          {checked ? "Enabled" : "Disabled"}
        </span>
      </div>
    )
  }

  if (spec.Kind === "enum" && spec.Options?.length) {
    return (
      <Select disabled={disabled} value={value} onValueChange={onChange}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue placeholder="Select a value" />
        </SelectTrigger>
        <SelectContent>
          {spec.Options.map((option) => {
            const detail = spec.Values?.find(
              (item) => item.value === option
            )?.description
            return (
              <SelectItem key={option} value={option}>
                {detail ? `${option} — ${detail}` : option}
              </SelectItem>
            )
          })}
        </SelectContent>
      </Select>
    )
  }

  if (spec.Kind === "list") {
    return (
      <Textarea
        id={id}
        disabled={disabled}
        placeholder={
          spec.Input?.item_shape
            ? `Comma-separated ${spec.Input.item_shape} values`
            : "Comma-separated values"
        }
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    )
  }

  return (
    <Input
      id={id}
      disabled={disabled}
      min={
        spec.Kind === "int" && spec.Input?.has_min_int
          ? spec.Input.min_int
          : undefined
      }
      max={
        spec.Kind === "int" && spec.Input?.has_max_int
          ? spec.Input.max_int
          : undefined
      }
      type={
        spec.Secret
          ? "password"
          : spec.Kind === "int"
            ? "number"
            : spec.Input?.shape === "url"
              ? "url"
              : "text"
      }
      autoComplete={spec.Secret ? "off" : undefined}
      placeholder={
        spec.Secret
          ? "Enter replacement secret"
          : spec.Input?.shape
            ? spec.Input.shape
            : "Value"
      }
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  )
}
