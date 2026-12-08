import {
  callIntegration,
  type IntegrationBinding,
} from "@/operator/integrations/model"

export type RuntimeConfigSource = {
  exists: boolean
  format: string
  file: string
  revision: number
}
export type RuntimeConfigSetting = {
  key: string
  label: string
  kind: string
  value: string
  secret: boolean
  configured: boolean
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid Go configuration projection")
  return value as Record<string, unknown>
}

export function projectConfigSource(value: unknown): RuntimeConfigSource {
  const v = object(value)
  if (
    typeof v.exists !== "boolean" ||
    typeof v.format !== "string" ||
    typeof v.file !== "string" ||
    v.format.length > 24 ||
    v.file.length > 128 ||
    !/^[\w.-]+$/.test(v.file) ||
    v.file === ".." ||
    typeof v.revision !== "number" ||
    !Number.isSafeInteger(v.revision) ||
    v.revision < 0
  ) {
    throw new Error("Unsafe Go configuration source")
  }
  return {
    exists: v.exists,
    format: v.format,
    file: v.file,
    revision: v.revision,
  }
}

export function projectConfigSnapshot(value: unknown): RuntimeConfigSetting[] {
  if (
    !Array.isArray(value) ||
    value.length > 256 ||
    JSON.stringify(value).length > 48 * 1024
  ) {
    throw new Error("Go configuration snapshot exceeds safe bounds")
  }
  return value.map((entry) => {
    const v = object(entry)
    if (
      typeof v.key !== "string" ||
      typeof v.label !== "string" ||
      typeof v.kind !== "string" ||
      typeof v.value !== "string" ||
      typeof v.secret !== "boolean" ||
      typeof v.configured !== "boolean" ||
      v.key.length > 128 ||
      v.label.length > 160 ||
      v.kind.length > 32 ||
      v.value.length > 512 ||
      !/^[\w.-]+$/.test(v.key) ||
      (v.secret && v.value !== "<redacted>")
    ) {
      throw new Error("Unsafe Go configuration setting")
    }
    return {
      key: v.key,
      label: v.label,
      kind: v.kind,
      value: v.value,
      secret: v.secret,
      configured: v.configured,
    }
  })
}

export async function inspectRuntimeConfiguration(binding: IntegrationBinding) {
  const [source, snapshot] = await Promise.all([
    callIntegration(binding, "config.path"),
    callIntegration(binding, "config.snapshot.read"),
  ])
  return {
    source: projectConfigSource(source),
    settings: projectConfigSnapshot(snapshot),
  }
}
