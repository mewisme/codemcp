import type {
  UpstreamOAuthLogin,
  UpstreamOAuthSession,
  UpstreamOAuthStatus,
  UpstreamServer,
  UpstreamServerStatus,
  UpstreamServerTools,
} from "@/lib/api-types"
import { analyzeUpstreamServerJSON } from "@/lib/mcp-server-json"
import { invokeDesktopRuntimeOperation } from "@/native/operator"

export type UpstreamBinding = {
  targetId: string
  runId?: string
  generation?: number
  connected: boolean
}

export type UpstreamForm = {
  id: string
  name: string
  transport: "http" | "stdio"
  url: string
  command: string
  cwd: string
  authType: "auto" | "oauth" | "none"
  scope: string
  expose: "all" | "allowlist" | "meta_only" | "none"
  toolPrefix: string
  enabled: boolean
  allowPrivateNetwork: boolean
}

export const emptyUpstreamForm: UpstreamForm = {
  id: "",
  name: "",
  transport: "http",
  url: "",
  command: "",
  cwd: "",
  authType: "auto",
  scope: "",
  expose: "all",
  toolPrefix: "",
  enabled: true,
  allowPrivateNetwork: false,
}

export function requireUpstreamBinding(binding: UpstreamBinding): void {
  if (
    !binding.connected ||
    !binding.targetId ||
    !binding.runId ||
    binding.generation === undefined ||
    !Number.isSafeInteger(binding.generation)
  ) {
    throw new Error("A bound Go runtime session is required")
  }
}

export function upstreamInvoke<T>(
  binding: UpstreamBinding,
  operation: string,
  input: unknown = {},
  confirmed = false
): Promise<T> {
  requireUpstreamBinding(binding)
  return invokeDesktopRuntimeOperation<T>(
    operation,
    input,
    confirmed,
    binding.targetId,
    binding.generation,
    binding.runId
  )
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Go upstream response")
  }
  return value as Record<string, unknown>
}

function ownerFingerprint(value: unknown): string {
  const fingerprint = record(value).expected_fingerprint
  if (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)) {
    throw new Error(
      "Go upstream concurrency precondition is unavailable; refresh or upgrade the runtime"
    )
  }
  return fingerprint
}

export function sanitizedServer(value: unknown): UpstreamServer {
  const row = record(value)
  if (
    typeof row.id !== "string" ||
    !row.id ||
    typeof row.name !== "string" ||
    !["http", "stdio"].includes(String(row.transport)) ||
    typeof row.enabled !== "boolean"
  ) {
    throw new Error("Invalid Go upstream server")
  }
  const server = value as UpstreamServer
  return {
    id: server.id,
    name: server.name,
    transport: server.transport,
    enabled: server.enabled,
    url: server.transport === "http" ? safeEndpoint(server.url ?? "") : "",
    command: server.transport === "stdio" ? server.command : "",
    cwd: server.cwd,
    auth: {
      type:
        server.auth?.type ?? (server.transport === "http" ? "auto" : "none"),
      scope: server.auth?.scope,
    },
    tool_prefix: server.tool_prefix,
    expose: server.expose,
    tools: server.tools,
    disabled_tools: server.disabled_tools,
    idle_timeout_sec: server.idle_timeout_sec,
    allow_private_network: server.allow_private_network,
  }
}

export function safeEndpoint(value: string): string {
  try {
    const url = new URL(value)
    if (url.protocol !== "http:" && url.protocol !== "https:")
      return "Configured URL"
    return url.origin + url.pathname
  } catch {
    return value ? "Configured URL" : ""
  }
}

export function validateUpstreamList(value: unknown): UpstreamServer[] {
  if (!Array.isArray(value) || value.length > 512) {
    throw new Error("Invalid Go upstream inventory")
  }
  const servers = value.map(sanitizedServer)
  if (new Set(servers.map((item) => item.id)).size !== servers.length) {
    throw new Error("Duplicate upstream server IDs")
  }
  return servers
}

export function validateUpstreamStatus(
  value: unknown,
  id: string
): UpstreamServerStatus {
  const item = record(value)
  if (
    item.id !== id ||
    !["connected", "unknown", "unreachable", "disabled"].includes(
      String(item.health)
    ) ||
    typeof item.connected !== "boolean" ||
    typeof item.tool_count !== "number" ||
    !Number.isSafeInteger(item.tool_count) ||
    item.tool_count < 0 ||
    !Array.isArray(item.proxied_tools)
  ) {
    throw new Error("Invalid Go upstream health response")
  }
  const status = value as UpstreamServerStatus
  return {
    id: status.id,
    name: status.name,
    transport: status.transport,
    enabled: status.enabled,
    auth: status.auth,
    health: status.health,
    connected: status.connected,
    tool_count: status.tool_count,
    expose: status.expose,
    proxied_tools: status.proxied_tools.slice(0, 500),
  }
}

export function validateUpstreamTools(
  value: unknown,
  id: string
): UpstreamServerTools {
  const row = record(value)
  const server = sanitizedServer(row.server)
  if (
    server.id !== id ||
    !Array.isArray(row.tools) ||
    row.tools.length > 500 ||
    !Array.isArray(row.proxied_tools) ||
    row.proxied_tools.length > 500 ||
    row.tools.some((tool) => typeof tool?.name !== "string")
  ) {
    throw new Error("Invalid Go upstream tool catalog")
  }
  return {
    server,
    tools: row.tools as UpstreamServerTools["tools"],
    proxied_tools: row.proxied_tools as string[],
  }
}

export function validateOAuthStatus(
  value: unknown,
  id: string
): UpstreamOAuthStatus {
  const row = record(value)
  if (
    row.server_id !== id ||
    typeof row.configured !== "boolean" ||
    typeof row.expired !== "boolean"
  ) {
    throw new Error("Invalid Go upstream OAuth status")
  }
  return {
    server_id: id,
    configured: row.configured,
    expired: row.expired,
    has_refresh_token: row.has_refresh_token === true,
    issuer: typeof row.issuer === "string" ? row.issuer : undefined,
    registration:
      typeof row.registration === "string" ? row.registration : undefined,
    expires_at: typeof row.expires_at === "string" ? row.expires_at : undefined,
  }
}

export function validateOAuthSession(value: unknown): UpstreamOAuthSession {
  const row = record(value)
  if (
    typeof row.session_id !== "string" ||
    row.session_id.length < 8 ||
    typeof row.authorization_url !== "string" ||
    typeof row.expires_at !== "string" ||
    !Number.isFinite(Date.parse(row.expires_at))
  ) {
    throw new Error("Invalid Go OAuth authorization session")
  }
  const url = new URL(row.authorization_url)
  if (
    url.protocol !== "https:" &&
    !(
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    )
  ) {
    throw new Error("OAuth authorization URL must use HTTPS or loopback HTTP")
  }
  return {
    session_id: row.session_id as string,
    authorization_url: row.authorization_url as string,
    expires_at: row.expires_at as string,
  }
}

export function formForServer(server: UpstreamServer): UpstreamForm {
  return {
    id: server.id,
    name: server.name,
    transport: server.transport as "http" | "stdio",
    url: "",
    command: "",
    cwd: server.cwd ?? "",
    authType: (server.auth?.type ?? "none") as UpstreamForm["authType"],
    scope: server.auth?.scope ?? "",
    expose: (server.expose ?? "all") as UpstreamForm["expose"],
    toolPrefix: server.tool_prefix ?? "",
    enabled: server.enabled,
    allowPrivateNetwork: server.allow_private_network === true,
  }
}

export function formServer(
  form: UpstreamForm,
  previous?: UpstreamServer
): UpstreamServer {
  const id = form.id.trim()
  const name = form.name.trim()
  if (!id || !name || id.length > 128 || !/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new Error(
      "Server ID and name are required; ID must use letters, numbers, underscore or dash"
    )
  }
  const transport = form.transport
  if (previous && previous.transport !== transport) {
    throw new Error("Changing transport requires creating a new server")
  }
  if (transport === "http" && !form.url.trim() && !previous?.url) {
    throw new Error("HTTP upstream URL is required")
  }
  if (transport === "stdio" && !form.command.trim() && !previous?.command) {
    throw new Error("Stdio upstream command is required")
  }
  const url = form.url.trim() || previous?.url || ""
  const command = form.command.trim() || previous?.command || ""
  if (transport === "http" && form.url.trim()) {
    const parsed = new URL(url)
    if (!["https:", "http:"].includes(parsed.protocol)) {
      throw new Error("HTTP upstream must use HTTP or HTTPS")
    }
  }
  return {
    ...previous,
    id,
    name,
    transport,
    enabled: form.enabled,
    ...(transport === "http" ? { url, command: "" } : { command, url: "" }),
    cwd: form.cwd.trim(),
    auth: {
      type: transport === "stdio" ? "none" : form.authType,
      scope: form.scope.trim(),
    },
    expose: form.expose,
    tool_prefix: form.toolPrefix.trim(),
    allow_private_network: form.allowPrivateNetwork,
  }
}

export async function loadUpstreamList(binding: UpstreamBinding) {
  return validateUpstreamList(
    await upstreamInvoke<unknown>(binding, "upstream.server.list")
  )
}

export async function inspectUpstream(binding: UpstreamBinding, id: string) {
  return sanitizedServer(
    await upstreamInvoke<unknown>(binding, "upstream.server.show", { id })
  )
}

export async function saveUpstream(
  binding: UpstreamBinding,
  form: UpstreamForm,
  snapshot?: UpstreamServer
) {
  if (snapshot) {
    const currentRaw = await upstreamInvoke<UpstreamServer>(
      binding,
      "upstream.server.show",
      { id: snapshot.id }
    )
    const current = sanitizedServer(currentRaw)
    if (JSON.stringify(current) !== JSON.stringify(snapshot)) {
      throw new Error("Server settings changed in Go; refresh before editing")
    }
    const expectedFingerprint = ownerFingerprint(currentRaw)
    return upstreamInvoke<UpstreamServer>(
      binding,
      "upstream.server.configure",
      {
        id: snapshot.id,
        server: formServer(form, currentRaw),
        ExpectedFingerprint: expectedFingerprint,
      },
      true
    )
  }
  return upstreamInvoke<UpstreamServer>(
    binding,
    "upstream.server.add",
    { server: formServer(form) },
    true
  )
}

export async function mutateUpstream(
  binding: UpstreamBinding,
  snapshot: UpstreamServer,
  operation: "enable" | "disable" | "remove"
) {
  const currentRaw = await upstreamInvoke<unknown>(
    binding,
    "upstream.server.show",
    { id: snapshot.id }
  )
  const fresh = sanitizedServer(currentRaw)
  if (JSON.stringify(fresh) !== JSON.stringify(snapshot)) {
    throw new Error("Server changed in Go; refresh before proceeding")
  }
  const expectedFingerprint = ownerFingerprint(currentRaw)
  return upstreamInvoke(
    binding,
    "upstream.server." + operation,
    { id: snapshot.id, ExpectedFingerprint: expectedFingerprint },
    true
  )
}

export async function importUpstreamJSON(
  binding: UpstreamBinding,
  contents: string
) {
  if (new TextEncoder().encode(contents).length > 262144) {
    throw new Error("Import exceeds 256 KiB")
  }
  const parsed = analyzeUpstreamServerJSON(contents)
  if (
    parsed.error ||
    parsed.items.length !== 1 ||
    !parsed.items[0]?.server ||
    parsed.items[0].errors.length > 0
  ) {
    throw new Error("Import a single valid MCP server JSON definition")
  }
  const server = parsed.items[0].server
  return upstreamInvoke(binding, "upstream.server.add", { server }, true)
}

export function upstreamStatus(
  binding: UpstreamBinding,
  id: string,
  refresh = false
) {
  return upstreamInvoke<unknown>(binding, "upstream.server.status", {
    id,
    refresh,
  }).then((value) => validateUpstreamStatus(value, id))
}

export function upstreamTools(
  binding: UpstreamBinding,
  id: string,
  refresh = false
) {
  return upstreamInvoke<unknown>(binding, "upstream.server.tools", {
    id,
    refresh,
  }).then((value) => validateUpstreamTools(value, id))
}

export function oauthStatus(binding: UpstreamBinding, id: string) {
  return upstreamInvoke<unknown>(binding, "upstream.server.auth.status", {
    id,
  }).then((value) => validateOAuthStatus(value, id))
}

export function oauthBegin(
  binding: UpstreamBinding,
  id: string,
  options: UpstreamOAuthLogin = {}
) {
  return upstreamInvoke<unknown>(
    binding,
    "upstream.server.auth.login",
    { id, ...options },
    true
  ).then(validateOAuthSession)
}

export function oauthComplete(
  binding: UpstreamBinding,
  id: string,
  sessionId: string,
  callbackURL: string
) {
  if (!callbackURL.trim() || callbackURL.length > 8192) {
    throw new Error(
      "A complete callback URL of at most 8192 characters is required"
    )
  }
  return upstreamInvoke<unknown>(
    binding,
    "upstream.server.auth.complete",
    { id, session_id: sessionId, callback_url: callbackURL },
    true
  ).then((value) => validateOAuthStatus(value, id))
}

export function oauthLogout(binding: UpstreamBinding, id: string) {
  return upstreamInvoke<unknown>(
    binding,
    "upstream.server.auth.logout",
    { id },
    true
  ).then((value) => validateOAuthStatus(value, id))
}
