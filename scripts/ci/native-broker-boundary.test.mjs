import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

const script = path.resolve(import.meta.dirname, "native-broker-boundary.sh")

function run(args, configDir) {
  return spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, CM_CONFIG_DIR: configDir ?? "" },
  })
}

test("host acceptance harness requires an explicit mode", () => {
  for (const args of [[], ["unknown"], ["source", "acceptance"], ["--help"]]) {
    const result = run(args)
    assert.equal(result.status, 2, `${args}: ${result.stdout} ${result.stderr}`)
    assert.match(result.stderr, /usage:/)
    assert.equal(result.stdout, "")
  }
})

test("source and acceptance require isolated repository-owned test configuration", () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "native-broker-host-acceptance-"))
  try {
    for (const mode of ["source", "acceptance"]) {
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
