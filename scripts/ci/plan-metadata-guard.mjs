import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const identifierOrdinal = /phase[-_]?\d{1,4}(?!\d)/i
const proseOrdinal = /\b(?:implementation|current|next|completed|this|plan)\s+phase\s*#?\d+\b/i
const commentOrdinal = /^\s*(?:\/\/|#|\/\*+|\*)\s*(?:(?:implemented|completed|done)\s+in\s+)?phase\s*#?\d+\b/i
const completionOrdinal = /\bphase\s+#?\d+\s+(?:completed|done|implemented)\b/i
const identifierPathOrdinal = /(?:^|[._/-])phase[-_]?\d{1,4}(?=[._/-]|$)/i
const sourceExtensions = new Set([
  ".go", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".rs", ".py",
  ".java", ".kt", ".cs", ".c", ".h", ".cpp", ".hpp", ".sh", ".ps1",
  ".yaml", ".yml", ".json", ".toml", ".sql", ".md",
])
const fixtureFile = "scripts/ci/plan-metadata-guard.test.mjs"

function runGit(args, cwd = root) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error("git " + args[0] + " failed: " + result.stderr.trim())
  return result.stdout
}

function isTrackedArtifact(filename) {
  const normalized = filename.replaceAll("\\", "/")
  return !normalized.startsWith(".cm/") && !normalized.startsWith(".git/")
}

function isTextArtifact(filename) {
  return isTrackedArtifact(filename) && sourceExtensions.has(path.posix.extname(filename).toLowerCase())
}

function normalizeSlug(value) {
  if (!/^[a-z0-9][a-z0-9-]{7,63}$/.test(value) || !value.includes("-")) {
    throw new Error("plan name must be a canonical multi-word slug")
  }
  return value
}

function slugPattern(slug) {
  return new RegExp("(^|[^\\w])" + slug.replaceAll("-", "[-_]") + "(?![\\w])", "i")
}

function finding(filename, line, kind, value) {
  return { path: filename, line, kind, value: value.trim().slice(0, 180) }
}

export function inspectPath(filename, planNames = []) {
  if (!isTrackedArtifact(filename)) return []
  const matched = filename.replaceAll("\\", "/").split("/").find((part) => identifierPathOrdinal.test(part))
  if (matched) return [finding(filename, 0, "plan-derived phase in artifact path", matched)]
  const matchingSlug = planNames.find((slug) => slugPattern(normalizeSlug(slug)).test(filename.replaceAll("/", " ")))
  return matchingSlug ? [finding(filename, 0, "plan name in artifact path", matchingSlug)] : []
}

export function inspectAddedLine(filename, line, number, planNames = []) {
  if (!isTextArtifact(filename) || filename.replaceAll("\\", "/") === fixtureFile) return []
  const clean = line.trim()
  if (clean === "" || clean.startsWith("+++")) return []
  if (identifierOrdinal.test(line) || proseOrdinal.test(line) || commentOrdinal.test(line) || completionOrdinal.test(line)) {
    return [finding(filename, number, "plan phase reference", line)]
  }
  const matchingSlug = planNames.find((slug) => slugPattern(normalizeSlug(slug)).test(line))
  return matchingSlug ? [finding(filename, number, "plan name " + matchingSlug + " in domain source", line)] : []
}

export function inspectCommitSubject(subject, planNames = []) {
  if (/\bphase\s*#?\d+\b/i.test(subject) || identifierOrdinal.test(subject)) {
    return [finding("commit subject", 0, "implementation phase in commit subject", subject)]
  }
  const matchingSlug = planNames.find((slug) => slugPattern(normalizeSlug(slug)).test(subject))
  return matchingSlug ? [finding("commit subject", 0, "plan name in commit subject", subject)] : []
}

export function parseChangedPaths(data) {
  const parts = data.split("\0")
  const paths = []
  for (let index = 0; index < parts.length && parts[index];) {
    const code = parts[index++]
    if (/^[RC]\d+$/.test(code)) {
      const previous = parts[index++]
      const current = parts[index++]
      if (current) paths.push({ previous, current, status: code[0] })
    } else if (/^[AMT]$/.test(code)) {
      const current = parts[index++]
      if (current) paths.push({ previous: null, current, status: code })
    } else {
      throw new Error("unsupported git diff status " + JSON.stringify(code))
    }
  }
  return paths
}

export function inspectPatch(filename, patch, planNames = []) {
  const problems = []
  let newLine = 0
  let inHunk = false
  for (const line of patch.split("\n")) {
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (match) {
      newLine = Number(match[1])
      inHunk = true
      continue
    }
    if (!inHunk) continue
    if (line.startsWith("+") && !line.startsWith("+++")) {
      problems.push(...inspectAddedLine(filename, line.slice(1), newLine, planNames))
      newLine++
    } else if (line.startsWith(" ")) {
      newLine++
    } else if (line.startsWith("diff --git ")) {
      inHunk = false
    }
  }
  return problems
}

export function inspectChanges(base, head, planNames = [], cwd = root) {
  const changes = parseChangedPaths(
    runGit(["diff", "--name-status", "-z", "--find-renames", "--diff-filter=ACMRT", base, head, "--"], cwd),
  )
  const problems = []
  for (const { previous, current, status } of changes) {
    if (status === "A" || status === "R" || status === "C") problems.push(...inspectPath(current, planNames))
    if (!isTextArtifact(current)) continue
    const files = previous ? [previous, current] : [current]
    const patch = runGit(
      ["diff", "--no-ext-diff", "--no-color", "--unified=0", "--find-renames", base, head, "--", ...files],
      cwd,
    )
    problems.push(...inspectPatch(current, patch, planNames))
  }
  return problems
}

export function adoptionBase(base, head, cwd = root) {
  const tracked = spawnSync("git", ["cat-file", "-e", base + ":scripts/ci/plan-metadata-guard.mjs"], {
    cwd, encoding: "utf8", windowsHide: true,
  })
  if (tracked.error) throw tracked.error
  if (tracked.status === 0) return base
  const revisions = runGit([
    "log", "--reverse", "--diff-filter=A", "--format=%H", base + ".." + head,
    "--", "scripts/ci/plan-metadata-guard.mjs",
  ], cwd).trim().split("\n").filter(Boolean)
  if (!revisions.length) return base
  return runGit(["rev-parse", revisions[0] + "^"], cwd).trim()
}

export function inspectCommitSubjects(base, head, planNames = [], cwd = root) {
  const subjects = runGit(["log", "--format=%h%x09%s", base + ".." + head], cwd)
  return subjects.split("\n").filter(Boolean).flatMap((record) => {
    const separator = record.indexOf("\t")
    if (separator < 0) throw new Error("invalid commit summary")
    const sha = record.slice(0, separator)
    return inspectCommitSubject(record.slice(separator + 1), planNames).map((issue) => ({ ...issue, path: "commit " + sha }))
  })
}

function localPlanNames(cwd = root) {
  const folder = path.join(cwd, ".cm", "plans")
  try {
    return fs.readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => entry.name.slice(0, -3))
      .filter((slug) => /^[a-z0-9][a-z0-9-]{7,63}$/.test(slug) && slug.includes("-"))
  } catch (error) {
    if (error.code === "ENOENT") return []
    throw error
  }
}

function argsFromCLI(args) {
  let base = ""
  let head = "HEAD"
  const plans = []
  let checkCommits = false
  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case "--base":
        base = args[++i] || ""
        break
      case "--head":
        head = args[++i] || ""
        break
      case "--plan-name":
        plans.push(normalizeSlug(args[++i] || ""))
        break
      case "--check-commits":
        checkCommits = true
        break
      default:
        throw new Error("usage: node scripts/ci/plan-metadata-guard.mjs --base REV [--head REV] [--plan-name slug] [--check-commits]")
    }
  }
  if (!base) throw new Error("--base is required to compare only new changes")
  return { base, head, plans, checkCommits }
}

function main() {
  const { base, head, plans, checkCommits } = argsFromCLI(process.argv.slice(2))
  const names = [...new Set([...plans, ...localPlanNames()])]
  for (const revision of [base, head]) {
    if (!/^[a-zA-Z0-9_./~^{}-]+$/.test(revision)) throw new Error("invalid revision")
  }
  const compareBase = adoptionBase(base, head)
  const found = [...inspectChanges(compareBase, head, names), ...(checkCommits ? inspectCommitSubjects(compareBase, head, names) : [])]
  for (const issue of found) {
    const location = issue.line ? issue.path + ":" + issue.line : issue.path
    console.error(location + ": " + issue.kind + ": " + issue.value)
  }
  if (found.length) {
    console.error(found.length + " new plan-metadata fingerprint(s); use a domain name or request a reviewed exception.")
    process.exitCode = 1
  } else {
    console.log("New implementation artifacts contain no detected plan-metadata fingerprints.")
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
