import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import test from "node:test"
import {
  adoptionBase,
  inspectAddedLine,
  inspectChanges,
  inspectCommitSubject,
  inspectCommitSubjects,
  inspectPatch,
  inspectPath,
  parseChangedPaths,
} from "./plan-metadata-guard.mjs"

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

function repository(action) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "artifact-guard-"))
  try {
    git(root, "init", "-q")
    git(root, "config", "user.email", "unit@test.invalid")
    git(root, "config", "user.name", "Fixture")
    fs.writeFileSync(path.join(root, "README.md"), "Baseline\n")
    git(root, "add", ".")
    git(root, "commit", "-qm", "Create baseline")
    const baseline = git(root, "rev-parse", "HEAD")
    return action(root, baseline)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

function write(root, filename, content) {
  const target = path.join(root, filename)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
}

function commit(root) {
  git(root, "add", "-A")
  git(root, "commit", "-qm", "Add behavior coverage")
  return git(root, "rev-parse", "HEAD")
}

test("new domain artifacts are screened by stable path, not general words", () => {
  assert.equal(inspectPath("internal/runtime/desktoptransport/integrations_phase21_test.go").length, 1)
  assert.equal(inspectPath("desktop/src/shell/developer-entrypoints-phase21.test.tsx").length, 1)
  assert.equal(inspectPath("internal/application/phase13_trace_test.go").length, 1)
  assert.deepEqual(inspectPath("internal/plan/document_test.go"), [])
  assert.deepEqual(inspectPath("desktop/src/lib/download-progress.ts"), [])
  assert.deepEqual(inspectPath(".cm/plans/local-phase21.md"), [])
})

test("generated artifacts and canonical plan slugs cannot carry execution metadata", () => {
  assert.equal(inspectPath("assets/reports/phase21-summary.svg").length, 1)
  assert.equal(inspectPath("artifacts/phase21-coverage.bin").length, 1)
  assert.equal(inspectPath("docs/desktop-transport-integrity-status.md", ["desktop-transport-integrity"]).length, 1)
  assert.deepEqual(inspectPath("artifacts/download-progress.svg"), [])
  assert.deepEqual(inspectPath("docs/transport-integrity.md", ["desktop-transport-integrity"]), [])
})

test("new test identifiers and explicit phase status comments are flagged", () => {
  assert.equal(inspectAddedLine("internal/runtime/transport_test.go", "func TestTransportPhase21Status(t *testing.T) {", 7).length, 1)
  assert.equal(inspectAddedLine("desktop/src/transport.test.tsx", 'test("phase21 readiness", () => {})', 8).length, 1)
  assert.equal(inspectAddedLine("internal/runtime/status.go", "// Completed in Phase 21", 10).length, 1)
  assert.equal(inspectAddedLine("internal/runtime/status.go", "next plan phase 21", 11).length, 1)
  assert.deepEqual(inspectAddedLine("internal/runtime/status.go", "const downloadProgress = 3", 12), [])
  assert.deepEqual(inspectAddedLine("internal/runtime/status.go", "processPhase = step.phase", 13), [])
})

test("literal implementation plan slugs are flagged with a provided canonical name", () => {
  const slugs = ["desktop-transport-integrity"]
  const result = inspectAddedLine("internal/runtime/transport.go", 'const planName = "desktop-transport-integrity"', 2, slugs)
  assert.equal(result.length, 1)
  assert.deepEqual(inspectAddedLine("internal/runtime/transport.go", 'const label = "transport integrity"', 3, slugs), [])
  assert.deepEqual(inspectAddedLine("scripts/ci/plan-metadata-guard.test.mjs", "phase21", 4, slugs), [])
})

test("first-time adoption ignores legacy work predating the guard", () => {
  repository((root, original) => {
    write(root, "pkg/legacy_phase21_test.go", "func TestLegacyPhase21() {}\n")
    const old = commit(root)
    write(root, "scripts/ci/plan-metadata-guard.mjs", "export const enabled = true\n")
    write(root, "pkg/domain_test.go", "func TestDomainResult() {}\n")
    const introduced = commit(root)
    assert.equal(adoptionBase(original, introduced, root), old)
    assert.deepEqual(inspectChanges(adoptionBase(original, introduced, root), introduced, [], root), [])
    assert.equal(adoptionBase(old, introduced, root), old)
    write(root, "pkg/new_phase22_test.go", "func TestImportant() {}\n")
    const next = commit(root)
    assert.equal(adoptionBase(introduced, next, root), introduced)
    assert.equal(inspectChanges(adoptionBase(original, next, root), next, [], root).length, 1)
  })
})

test("commit messages describe domain behavior rather than implementation milestones", () => {
  assert.equal(inspectCommitSubject("feat(runtime): close phase 21").length, 1)
  assert.equal(inspectCommitSubject("test(transport): add phase21 coverage").length, 1)
  assert.equal(inspectCommitSubject("feat: desktop-transport-integrity", ["desktop-transport-integrity"]).length, 1)
  assert.deepEqual(inspectCommitSubject("test(transport): reject unauthorized operations"), [])
})

test("commit-range inspection checks newly introduced subjects only", () => {
  repository((root, baseline) => {
    write(root, "pkg/auth_test.go", "func TestAuthorized() {}\n")
    git(root, "add", ".")
    git(root, "commit", "-qm", "test: phase 21 acceptance")
    const head = git(root, "rev-parse", "HEAD")
    assert.equal(inspectCommitSubjects(baseline, head, [], root).length, 1)
    assert.deepEqual(inspectCommitSubjects(head, head, [], root), [])
  })
})

test("Git -z parses renames and additions without losing paths containing spaces", () => {
  assert.deepEqual(parseChangedPaths("A\0a file.go\0R100\0old.go\0new.go\0M\0x.ts\0"), [
    { previous: null, current: "a file.go", status: "A" },
    { previous: "old.go", current: "new.go", status: "R" },
    { previous: null, current: "x.ts", status: "M" },
  ])
})

test("patch inspections only examine new lines at correct locations", () => {
  const diff = [
    "@@ -2 +2,2 @@",
    "-TestTransportReady()",
    "+TestTransportPhase21Ready()",
    "+TestTransportReady()",
    "@@ -8 +9 @@",
    "-before",
    "+after",
  ].join("\n")
  const found = inspectPatch("internal/runtime/transport_test.go", diff)
  assert.equal(found.length, 1)
  assert.equal(found[0].line, 2)
})

test("legacy phase-named files do not fail a later unrelated modification", () => {
  repository((root, base) => {
    write(root, "pkg/integrations_phase21_test.go", "func TestDomainReady() {}\n")
    commit(root)
    const original = git(root, "rev-parse", "HEAD")
    write(root, "pkg/integrations_phase21_test.go", "func TestDomainReady() {}\nfunc TestAnotherBehavior() {}\n")
    const current = commit(root)
    assert.deepEqual(inspectChanges(original, current, [], root), [])
    assert.ok(inspectChanges(base, current, [], root).length >= 1)
  })
})

test("new phase-ordinal file and test body are rejected by Git diff", () => {
  repository((root, base) => {
    write(root, "internal/runtime/integrations_phase21_test.go", "func TestIntegrationPhase21(t *testing.T) {}\n")
    const head = commit(root)
    const issues = inspectChanges(base, head, [], root)
    assert.equal(issues.length, 2)
    assert.equal(issues[0].line, 0)
    assert.equal(issues[1].line, 1)
  })
})

test("reviewed domain rename does not re-audit unchanged historic test body", () => {
  repository((root) => {
    write(root, "pkg/legacy_test.go", "func TestLegacyPhase21(t *testing.T) {}\n")
    const base = commit(root)
    fs.renameSync(path.join(root, "pkg/legacy_test.go"), path.join(root, "pkg/behavior_test.go"))
    const head = commit(root)
    assert.deepEqual(inspectChanges(base, head, [], root), [])
  })
})

test("unchanged older files and new domain-specific tests pass", () => {
  repository((root) => {
    write(root, "pkg/old_phase13_test.go", "func TestOldPhase13() {}\n")
    const base = commit(root)
    write(root, "pkg/authentication_contract_test.go", "func TestRejectUnauthorizedOperation() {}\n")
    const head = commit(root)
    assert.deepEqual(inspectChanges(base, head, [], root), [])
  })
})
