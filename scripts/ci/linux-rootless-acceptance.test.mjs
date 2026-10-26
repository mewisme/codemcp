import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

const script = path.resolve(import.meta.dirname, "linux-rootless-acceptance.sh")

function run(args, configDir = "") {
  return spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, CM_CONFIG_DIR: configDir },
  })
}

test("rootless acceptance rejects missing or ambiguous execution modes", () => {
  for (const args of [[], ["unknown"], ["source", "acceptance"], ["--help"]]) {
    const result = run(args)
    assert.equal(result.status, 2, `${args}: ${result.stdout} ${result.stderr}`)
    assert.match(result.stderr, /usage:/)
    assert.equal(result.stdout, "")
  }
})

test("source, automatic and manually mapped acceptance reject non-isolated configuration roots", () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "rootless-acceptance-reject-"))
  try {
    for (const mode of ["source", "acceptance", "manual"]) {
      for (const config of ["", outside]) {
        const result = run([mode], config)
        assert.equal(result.status, 2, `${mode}, ${config}: ${result.stdout} ${result.stderr}`)
        assert.match(result.stderr, /CM_CONFIG_DIR/)
        assert.equal(result.stdout, "")
      }
    }
  } finally {
    fs.rmSync(outside, { recursive: true, force: true })
  }
})
