import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const home = "/__codemcp_make_contract_home__"

function testEnv(overrides = {}) {
  const env = { ...process.env, HOME: home }
  for (const key of ["GOCACHE", "CM_GOCACHE", "CM_CONFIG_DIR", "GOMODCACHE", "GOTOOLCHAIN"]) delete env[key]
  Object.assign(env, overrides)
  return env
}

function dryRun(args, overrides = {}, cwd = root) {
  const env = testEnv(overrides)
  const makeArgs = cwd === root ? ["-n", ...args] : ["-n", "-C", root, ...args]
  return execFileSync("make", makeArgs, { cwd, env, encoding: "utf8" })
}

test("run, restart and build use Go's OS cache without changing the selected config root", () => {
  for (const [target, command] of [
    ["run", "go run"],
    ["restart", "go run"],
    ["build", "go build"],
  ]) {
    const output = dryRun([target])
    assert.doesNotMatch(output, /GOCACHE=/, `${target}: ${output}`)
    assert.ok(output.includes(command), `${target}: ${output}`)
    assert.doesNotMatch(output, /pnpm --dir desktop build:embedded/, target)
  }
})

test("isolated tests do not redirect Go cache into the operator config root", () => {
  for (const target of ["test", "test-race"]) {
    const output = dryRun([target])
    assert.ok(output.includes('CM_CONFIG_DIR="$tmp" go test'), output)
    assert.doesNotMatch(output, /GOCACHE=/)
    assert.doesNotMatch(output, /pnpm --dir desktop build:embedded/, target)
  }
})

test("EMBED=1 opts into frontend builds for Go targets", () => {
  for (const target of ["run", "up", "restart", "serve", "build", "check", "test", "test-race"]) {
    const output = dryRun([target, "EMBED=1"])
    assert.ok(output.includes("pnpm --dir desktop build:embedded"), `${target}: ${output}`)
  }
  assert.ok(dryRun(["frontend-build"]).includes("pnpm --dir desktop build:embedded"))
  assert.match(dryRun(["install-local", "EMBED=1"]), /install-local\.mjs --embed/)
  assert.doesNotMatch(dryRun(["install-local"]), /install-local\.mjs --embed/)
})

test("CM_CONFIG_DIR does not redirect Go cache into the selected config root", () => {
  const output = dryRun(["run"], { CM_CONFIG_DIR: "/explicit/config" })
  assert.doesNotMatch(output, /GOCACHE=/)
  assert.ok(output.includes("go run"), output)
})

test("Makefile resolves relative and spaced Go cache paths from its execution directory", () => {
  const caller = resolve(root, "scripts/dev")
  for (const [target, overrides, expected] of [
    ["build", { CM_GOCACHE: "relative cache/build" }, resolve(root, "relative cache/build")],
    ["restart", { CM_CONFIG_DIR: "ignored", CM_GOCACHE: "relative cache/build" }, resolve(root, "relative cache/build")],
    ["run", { CM_CONFIG_DIR: resolve(root, "absolute config/state"), CM_GOCACHE: "/explicit/cache" }, "/explicit/cache"],
  ]) {
    const output = dryRun([target], overrides, caller)
    assert.ok(output.includes(`GOCACHE="${expected}" go `), `${target}: ${output}`)
  }

  const host = dryRun(["build"], { GOCACHE: "relative host cache", CM_GOCACHE: "ignored" }, caller)
  assert.doesNotMatch(host, /GOCACHE=/)
})

test("forwarded config-dir flags defer to Go's host cache", () => {
  for (const args of [
    ["run", "ARGS=--config-dir=/cli/root status"],
    ["restart", "ARGS=--config-dir /cli/root"],
    ["config", "path", "ARGS=--config-dir=/cli/root"],
  ]) {
    const output = dryRun(args, { CM_CONFIG_DIR: "/env/root" })
    assert.doesNotMatch(output, /GOCACHE=/)
    assert.ok(output.includes("go run"), output)
    assert.ok(output.includes("--config-dir"), output)
  }
})

test("Makefile positional forwarding still appends ARGS once", () => {
  const output = dryRun(["config", "path", "ARGS=--json"])
  assert.match(output, /go run -ldflags "" \. config 'path' --json/)
  assert.equal(output.match(/go run/g)?.length, 1)
  assert.doesNotMatch(output, /pnpm --dir/)
})

test("explicit cache and Go toolchain environment remain authoritative", () => {
  const host = dryRun(["restart", "ARGS=--config-dir=/cli/root"], {
    GOCACHE: "/host/cache",
    GOMODCACHE: "/host/modules",
    GOTOOLCHAIN: "local",
    CM_GOCACHE: "/ignored/cm/cache",
  })
  assert.doesNotMatch(host, /GOCACHE=/)
  assert.ok(host.includes("go run"), host)

  const explicit = dryRun(["restart", "ARGS=--config-dir=/cli/root"], {
    CM_GOCACHE: "/explicit/cache",
  })
  assert.ok(explicit.includes('GOCACHE="/explicit/cache" go run'), explicit)

  const normal = dryRun(["build"], { GOCACHE: "/host/cache" })
  assert.doesNotMatch(normal, /GOCACHE=/)
})

test("native PowerShell developer launcher forwards arguments without WSL or config writes", () => {
  const script = readFileSync(resolve(root, "scripts/dev/run.ps1"), "utf8")
  assert.match(script, /\$forwardedArgs = @\(\$args\)/)
  assert.match(script, /\$env:GOCACHE/)
  assert.match(script, /\$env:CM_GOCACHE/)
  assert.doesNotMatch(script, /runtime[\\/]cache[\\/]go-build/)
  assert.match(script, /& pnpm --dir desktop build:embedded/)
  assert.match(script, /if \(\$env:EMBED -in/)
  assert.match(script, /& go run \. @forwardedArgs/)
  assert.match(script, /\$LASTEXITCODE/)
  assert.match(script, /Remove-Item Env:GOCACHE/)
  assert.doesNotMatch(script, /\bwsl(?:\.exe)?\b|windows-dev\.ps1|Remove-Item\s+-Recurse/i)
})

const powershell = ["pwsh", "powershell"].find((command) => {
  const result = spawnSync(command, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"])
  return !result.error && result.status === 0
})

function mockedPowerShell(cliArgs, overrides = {}, pnpmStatus = 0, cwd = root) {
  const scriptPath = resolve(root, "scripts/dev/run.ps1").replaceAll("'", "''")
  const command = `
    function pnpm { Write-Output ("PNPM:" + ($args -join "|")); $global:LASTEXITCODE = ${pnpmStatus} }
    function go { Write-Output ("GO:" + ($args -join "|") + ";CACHE=" + $env:GOCACHE + ";MOD=" + $env:GOMODCACHE + ";TOOL=" + $env:GOTOOLCHAIN + ";PWD=" + $PWD.ProviderPath); $global:LASTEXITCODE = 0 }
    & '${scriptPath}' ${cliArgs}
    exit $LASTEXITCODE
  `
  return spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", command], {
    cwd,
    env: testEnv(overrides),
    encoding: "utf8",
  })
}

test("PowerShell mocks preserve forwarded config roots and host toolchains", { skip: !powershell }, () => {
  const explicitRoot = mockedPowerShell("--config-dir=/cli/root restart", {
    CM_CONFIG_DIR: "/env/root",
    GOMODCACHE: "/host/modules",
    GOTOOLCHAIN: "local",
  })
  assert.equal(explicitRoot.status, 0, explicitRoot.stderr)
  assert.doesNotMatch(explicitRoot.stdout, /PNPM:/)
  assert.ok(explicitRoot.stdout.includes("GO:run|.|--config-dir=/cli/root|restart;CACHE=;MOD=/host/modules;TOOL=local"), explicitRoot.stdout)

  const splitRoot = mockedPowerShell('--config-dir "/cli root" restart', { CM_CONFIG_DIR: "/env/root" })
  assert.equal(splitRoot.status, 0, splitRoot.stderr)
  assert.ok(splitRoot.stdout.includes("GO:run|.|--config-dir|/cli root|restart;CACHE=;"), splitRoot.stdout)

  const defaultRoot = mockedPowerShell("restart", { CM_CONFIG_DIR: "/env/root" })
  assert.equal(defaultRoot.status, 0, defaultRoot.stderr)
  assert.ok(defaultRoot.stdout.includes("GO:run|.|restart;CACHE=;"), defaultRoot.stdout)

  const hostCache = mockedPowerShell("restart", { GOCACHE: "/host/cache" })
  assert.equal(hostCache.status, 0, hostCache.stderr)
  assert.ok(hostCache.stdout.includes(";CACHE=/host/cache;"), hostCache.stdout)

  const failedFrontend = mockedPowerShell("restart", { EMBED: "1" }, 17)
  assert.equal(failedFrontend.status, 17, failedFrontend.stderr)
  assert.doesNotMatch(failedFrontend.stdout, /GO:/)
})

test("PowerShell resolves relative and spaced cache paths against the Go run directory", { skip: !powershell }, () => {
  const caller = resolve(root, "scripts/dev")
  for (const [args, overrides, expectedCache] of [
    ["restart", { CM_GOCACHE: "relative cache/build" }, resolve(root, "relative cache/build")],
    ['--config-dir "cli root" restart', { CM_CONFIG_DIR: "ignored", CM_GOCACHE: "relative cache/build" }, resolve(root, "relative cache/build")],
    ["restart", { CM_CONFIG_DIR: "relative config/state", CM_GOCACHE: "/explicit/cache" }, "/explicit/cache"],
  ]) {
    const output = mockedPowerShell(args, overrides, 0, caller)
    assert.equal(output.status, 0, output.stderr)
    assert.ok(output.stdout.includes(`;CACHE=${expectedCache};`), output.stdout)
    assert.ok(output.stdout.includes(`;PWD=${root}`), output.stdout)
  }

  const cliRoot = mockedPowerShell('--config-dir "cli root" restart', { CM_CONFIG_DIR: "relative config/state" }, 0, caller)
  assert.equal(cliRoot.status, 0, cliRoot.stderr)
  assert.ok(cliRoot.stdout.includes("GO:run|.|--config-dir|cli root|restart;CACHE=;"), cliRoot.stdout)

  const hostCache = mockedPowerShell("restart", { GOCACHE: "relative host cache", CM_GOCACHE: "ignored" }, 0, caller)
  assert.equal(hostCache.status, 0, hostCache.stderr)
  assert.ok(hostCache.stdout.includes(";CACHE=relative host cache;"), hostCache.stdout)
})
