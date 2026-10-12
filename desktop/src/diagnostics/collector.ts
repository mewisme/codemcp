/**
 * Transport-neutral CodeMCP diagnostics collector.
 *
 * Sources declare stable category/event/reason names and numeric/boolean fields
 * only. Never pass URLs, prompt text, IDs, tokens, account details, arbitrary
 * exception strings or raw runtime payloads.
 *
 * The export schema can later be populated by other CodeMCP clients and
 * processes; this module intentionally knows nothing about React or Tauri.
 */
export type DiagnosticValues = Record<string, number | boolean | null>

export type DiagnosticEvent = {
  sequence: number
  at: number
  source: string
  kind: string
  values: DiagnosticValues
}

export type DiagnosticIncident = {
  at: number
  source: string
  reason: string
  events: DiagnosticEvent[]
}

export type DiagnosticSnapshot = {
  schema_version: 1
  producer: "codemcp"
  generated_at: string
  retention_seconds: number
  events: DiagnosticEvent[]
  incidents: DiagnosticIncident[]
}

type Settings = {
  retentionMs: number
  maxEvents: number
  maxIncidents: number
  followUpMs: number
}
const defaults: Settings = {
  retentionMs: 120_000,
  maxEvents: 240,
  maxIncidents: 4,
  followUpMs: 15_000,
}
const MAX_FIELDS = 48
const MAX_FIELD_NAME = 48
const identifier = /^[a-z][a-z0-9]*(?:[._-][a-z][a-z0-9]*)*$/

function validateName(value: string): void {
  if (value.length > 80 || !identifier.test(value)) {
    throw new Error(
      "Diagnostics category must use a stable, non-sensitive identifier"
    )
  }
}
function cleanValues(input: DiagnosticValues): DiagnosticValues {
  const safe: DiagnosticValues = {}
  for (const [name, value] of Object.entries(input).slice(0, MAX_FIELDS)) {
    if (name.length > MAX_FIELD_NAME || !identifier.test(name)) continue
    if (
      value === null ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      safe[name] = value
    }
  }
  return safe
}
const copyEvent = (entry: DiagnosticEvent): DiagnosticEvent => ({
  ...entry,
  values: { ...entry.values },
})

export function createDiagnosticsCollector(config: Partial<Settings> = {}) {
  const options = { ...defaults, ...config }
  let sequence = 0
  let events: DiagnosticEvent[] = []
  let incidents: DiagnosticIncident[] = []

  function retain(now: number) {
    events = events
      .filter((entry) => now - entry.at <= options.retentionMs)
      .slice(-options.maxEvents)
    // Incident snapshots contain copies of cross-source events. Apply the
    // same TTL as the live buffer so a manual export cannot leak arbitrarily
    // old diagnostics when the incident cap has not been reached.
    incidents = incidents
      .filter((incident) => now - incident.at <= options.retentionMs)
      .slice(-options.maxIncidents)
  }

  return {
    record(
      source: string,
      kind: string,
      values: DiagnosticValues = {},
      at = Date.now()
    ): DiagnosticEvent {
      validateName(source)
      validateName(kind)
      const event: DiagnosticEvent = {
        sequence: ++sequence,
        at,
        source,
        kind,
        values: cleanValues(values),
      }
      events.push(event)
      retain(at)
      for (const incident of incidents) {
        if (at >= incident.at && at - incident.at <= options.followUpMs) {
          incident.events.push(copyEvent(event))
          if (incident.events.length > options.maxEvents) {
            incident.events.shift()
          }
        }
      }
      return copyEvent(event)
    },

    captureIncident(source: string, reason: string, at = Date.now()): void {
      validateName(source)
      validateName(reason)
      retain(at)
      incidents.push({
        at,
        source,
        reason,
        // Cross-source context is useful when a WebView issue follows a
        // runtime reconnect or a native IPC failure.
        events: events.map(copyEvent),
      })
      incidents = incidents.slice(-options.maxIncidents)
    },

    snapshot(now = Date.now()): DiagnosticSnapshot {
      retain(now)
      return {
        schema_version: 1,
        producer: "codemcp",
        generated_at: new Date(now).toISOString(),
        retention_seconds: options.retentionMs / 1000,
        events: events.map(copyEvent),
        incidents: incidents.map((incident) => ({
          ...incident,
          events: incident.events.map(copyEvent),
        })),
      }
    },

    clear(): void {
      sequence = 0
      events = []
      incidents = []
    },
  }
}

/** Shared by every frontend diagnostics producer; no source-specific owners. */
export const diagnostics = createDiagnosticsCollector()
