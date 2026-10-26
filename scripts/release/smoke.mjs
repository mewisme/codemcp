import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import process from "node:process"
import { spawn, spawnSync } from "node:child_process"

process.noDeprecation = true

const protocolVersion = "2026-07-28"
const input = process.argv[2]
const runtimeOnly = process.argv[3] === "--runtime-only"
if (!input || process.argv.length > 4 || (process.argv[3] && !runtimeOnly)) {
  fail("usage: node scripts/release/smoke.mjs <binary> [--runtime-only]")
}

const binary = path.resolve(input)
const home = await mkdtemp(path.join(tmpdir(), "cm-release-smoke-"))
const env = { ...process.env, HOME: home, USERPROFILE: home, CM_TELEMETRY: "0" }
delete env.CM_TOOL_CONTEXT

const installRoot = path.join(home, "managed-install")
const installBin = process.platform === "win32" ? path.join(installRoot, "current") : path.join(home, "bin")
const configDir = path.join(home, "config")
const defaultConfigDir = path.join(home, ".cm")
const defaultSentinel = path.join(defaultConfigDir, "release-smoke-sentinel")
const allowedDir = path.join(home, "allowed")
const globalArgs = ["--config-dir", configDir]
const serverPort = await freePort()
let child = null

env.CM_INSTALL_DIR = installRoot
env.CM_BIN_DIR = installBin

try {
  await mkdir(defaultConfigDir, { recursive: true })
  await mkdir(allowedDir, { recursive: true })
  await writeFile(defaultSentinel, "keep\n")

  const rootHelp = run([], { quiet: true })
  if (!rootHelp.includes("Usage:\n  cm [command]")) fail(`bare cm did not render root help:\n${rootHelp}`)
  run(["version"], { quiet: true })

  if (!runtimeOnly) {
    run(["install", "--force"], { quiet: true })
    await verifySelfInstall()

    // "cm install" fully prepares CodeMCP, including config initialization
    // and the managed runtime. Tear that isolated setup down before testing
    // the standalone init/serve lifecycle. The explicit --runtime-only mode
    // never installs, upgrades or manages a system service.
    run(["down"], { quiet: true })
    run(["uninit"], { quiet: true })
  }

  run(["init"], { quiet: true })
  run(["config", "set", "permissions.allow_dirs", allowedDir], { quiet: true })
  run(["config", "set", "transports.http.mcp.port", String(serverPort)], { quiet: true })
  run(["config", "set", "transports.http.security.allow_unauthenticated_loopback", "true"], { quiet: true })
  run(["config", "set", "transports.http.mcp.auth.enabled", "false"], { quiet: true })
  run(["config", "set", "transports.http.mcp.enabled", "true"], { quiet: true })
  run(["config", "set", "transports.openai.enabled", "false"], { quiet: true })
  run(["config", "verify"], { quiet: true })

  const config = JSON.parse(await readFile(path.join(configDir, "config.json"), "utf8"))
  if (config.schema_version !== 1 || !config.transports?.http?.mcp?.enabled || config.transports.http.mcp.port !== serverPort ||
    config.transports.http.exposure.mode !== "none" || !config.transports.http.security.allow_unauthenticated_loopback ||
    config.transports.http.mcp.auth.enabled || config.transports.openai.enabled || !config.transports.cloudflare ||
    config.transports.cloudflare.quick.enabled || config.transports.cloudflare.managed.enabled ||
    "http" in config || "tunnel" in config || config.integrations?.cloudflare)
    fail("release smoke requires independent canonical schema-v1 transports")

  const workspaceID = await registerWorkspace(allowedDir)
  child = spawn(binary, [...globalArgs, "serve"], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk) => { stdout += chunk.toString() })
  child.stderr.on("data", (chunk) => { stderr += chunk.toString() })

  await waitForHealth(`http://127.0.0.1:${serverPort}/health`, child, () => `${stdout}\n${stderr}`)

  await verifyMCP(serverPort, workspaceID)

  await stopRuntimeChild(child)
  child = null

  run(["uninit"], { quiet: true })
  if (await readFile(defaultSentinel, "utf8") !== "keep\n") {
    fail("isolated release smoke modified the default config root")
  }

  const prefix = runtimeOnly ? "runtime-only smoke: binary -> init" : "release smoke: binary -> install -> init"
  console.log(`[OK] ${prefix} -> CLI workspace -> serve -> MCP health/discovery/tools -> graceful shutdown -> uninit`)
} catch (error) {
  console.error(`[FAIL] ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
} finally {
  if (child) await stopChild(child).catch(() => undefined)
  await rm(home, { recursive: true, force: true })
}

function run(args, { quiet = false } = {}) {
  if (globalArgs[0] !== "--config-dir" || !globalArgs[1] || path.resolve(globalArgs[1]) === path.resolve(defaultConfigDir)) {
    fail("release smoke requires an explicit isolated --config-dir")
  }
  const result = spawnSync(binary, [...globalArgs, ...args], { env, encoding: "utf8", windowsHide: true })
  if (result.error) fail(`${args.join(" ")}: ${result.error.message}`)
  if (result.status !== 0) {
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim()
    fail(`${args.join(" ")} failed with exit code ${result.status}${output ? `\n${output}` : ""}`)
  }
  const output = [result.stdout, result.stderr].filter(Boolean).join("").trim()
  if (!quiet && output) console.log(output)
  return output
}

async function verifySelfInstall() {
  const metadata = JSON.parse(await readFile(path.join(installRoot, "install.json"), "utf8"))
  if (metadata.method !== "direct" || typeof metadata.version !== "string" || !metadata.version) {
    fail(`self-install metadata mismatch: ${JSON.stringify(metadata)}`)
  }

  const executable = path.join(installRoot, "current", process.platform === "win32" ? "cm.exe" : "cm")
  const versionResult = spawnSync(executable, ["version"], { env, encoding: "utf8", windowsHide: true })
  if (versionResult.error || versionResult.status !== 0) {
    fail(`installed binary is not executable: ${versionResult.error?.message || versionResult.stderr}`)
  }

  const versionOutput = [versionResult.stdout, versionResult.stderr].filter(Boolean).join("\n")
  if (!versionOutput.includes(metadata.version)) {
    fail(`self-install metadata version does not match installed binary: ${JSON.stringify(metadata)}`)
  }

  const canonical = process.platform === "win32" ? executable : path.join(installBin, "cm")
  if (await realpath(canonical) !== await realpath(executable)) {
    fail(`canonical command does not resolve to current binary: ${canonical}`)
  }
}

async function verifyMCP(port, workspaceID) {
  const discover = await mcpRequest(port, "server/discover", {}, 1)
  assertStatus(discover.response, 200, "server/discover")
  if (!Array.isArray(discover.body?.result?.supportedVersions) || !discover.body.result.supportedVersions.includes(protocolVersion)) {
    fail(`server/discover did not advertise ${protocolVersion}: ${JSON.stringify(discover.body)}`)
  }

  const tools = await mcpRequest(port, "tools/list", {}, 2)
  assertStatus(tools.response, 200, "tools/list")
  if (tools.body?.error || !Array.isArray(tools.body?.result?.tools)) {
    fail(`tools/list returned invalid JSON-RPC tools: ${JSON.stringify(tools.body)}`)
  }
  const names = new Set((tools.body?.result?.tools || []).map((tool) => tool?.name))
  if (!names.has("get_version")) fail(`get_version missing from tools/list: ${JSON.stringify(tools.body)}`)
  if (!names.has("workspace_status")) fail(`workspace_status missing from tools/list: ${JSON.stringify(tools.body)}`)

  const version = await mcpRequest(port, "tools/call", { name: "get_version", arguments: {} }, 3)
  assertStatus(version.response, 200, "get_version")
  if (version.body?.error || version.body?.result?.isError === true) {
    fail(`get_version returned JSON-RPC/tool error: ${JSON.stringify(version.body)}`)
  }
  const value = version.body?.result?.structuredContent
  if (!value || typeof value.version !== "string") {
    fail(`get_version returned invalid structured content: ${JSON.stringify(version.body)}`)
  }

  const workspace = await mcpRequest(port, "tools/call", {
    name: "workspace_status",
    arguments: { workspace_id: workspaceID },
  }, 4)
  assertStatus(workspace.response, 200, "workspace_status")
  if (workspace.body?.error || workspace.body?.result?.isError === true ||
      !workspace.body?.result || typeof workspace.body.result !== "object") {
    fail(`workspace_status returned tool error: ${JSON.stringify(workspace.body)}`)
  }
  const workspaceStatus = workspace.body.result.structuredContent
  if (workspaceStatus?.workspace_id !== workspaceID ||
      typeof workspaceStatus.workspace_root !== "string" ||
      workspaceStatus.online !== true) {
    fail(`workspace_status returned the wrong or incomplete workspace: ${JSON.stringify(workspace.body)}`)
  }
}

async function registerWorkspace(workspacePath) {
  // Use the public CLI, never a Browser Admin REST endpoint. Register before
  // serve so the runtime starts with an already isolated workspace registry.
  run(["workspace", "register", workspacePath], { quiet: true })
  const raw = run(["workspace", "list", "--json"], { quiet: true })
  let workspaces
  try {
    workspaces = JSON.parse(raw)
  } catch {
    fail("workspace list --json returned invalid JSON")
  }
  const canonical = await realpath(workspacePath)
  if (!Array.isArray(workspaces)) fail("workspace list --json returned a non-list")
  for (const item of workspaces) {
    if (typeof item?.id !== "string" || !item.id || typeof item?.path !== "string") continue
    if (await realpath(item.path).catch(() => null) === canonical) return item.id
  }
  fail("workspace was not registered by the isolated CLI")
}

async function mcpRequest(port, method, params, id) {
  const payload = {
    jsonrpc: "2.0",
    id,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": protocolVersion,
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "release-smoke", version: "1.0.0" },
      },
    },
  }
  const headers = {
    "Content-Type": "application/json",
    "MCP-Protocol-Version": protocolVersion,
    "Mcp-Method": method,
  }
  if (method === "tools/call" && typeof params?.name === "string") headers["Mcp-Name"] = params.name

  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000),
  })
  let body
  try {
    body = await response.json()
  } catch (error) {
    fail(`${method} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  return { response, body }
}

function assertStatus(response, expected, label) {
  if (response.status !== expected) fail(`${label} status = ${response.status}, want ${expected}`)
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close((error) => error ? reject(error) : resolve(port))
    })
  })
}

async function waitForHealth(url, server, output) {
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (server.exitCode !== null) fail(`serve exited before health check with code ${server.exitCode}\n${output().trim()}`)
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) })
      if (response.ok) {
        const body = await response.json()
        if (body?.ok === true) return
      }
    } catch {}
    await sleep(100)
  }
  fail(`health check timed out: ${url}\n${output().trim()}`)
}

async function stopRuntimeChild(server) {
  if (server.exitCode !== null) return
  const controlPath = path.join(configDir, ".runtime-control.json")
  const control = JSON.parse(await readFile(controlPath, "utf8"))
  if (!control?.address || !control?.token || control?.pid !== server.pid) {
    fail(`runtime control state does not match child pid ${server.pid}`)
  }

  const response = await fetch(`http://${control.address}/shutdown`, {
    method: "POST",
    headers: { Authorization: `Bearer ${control.token}` },
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) fail(`runtime graceful shutdown returned HTTP ${response.status}`)

  const exited = await Promise.race([
    new Promise((resolve) => server.once("exit", () => resolve(true))),
    sleep(5000).then(() => false),
  ])
  if (!exited) fail(`runtime did not exit after graceful shutdown: pid ${server.pid}`)
}

async function stopChild(server) {
  if (server.exitCode !== null) return
  server.kill("SIGTERM")
  const exited = await Promise.race([
    new Promise((resolve) => server.once("exit", () => resolve(true))),
    sleep(5000).then(() => false),
  ])
  if (exited) return
  server.kill("SIGKILL")
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }
function fail(message) {
  // Preserve finally cleanup, even if a subprocess or control-plane command
  // refuses to run. Do not immediately terminate with process.exit().
  throw new Error(message)
}
