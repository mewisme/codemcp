export function errorText(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}
