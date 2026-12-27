// Planning and execution for `pnpm cache:*`. Only artifacts proven obsolete from `cargo metadata` are
// removed; everything that cannot be proven is reported and left alone. Links are never followed.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, rename, rm } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const GiB = 2 ** 30;
/** Suffix of a unit that was renamed for removal; a leftover one is an interrupted removal. */
export const TRASH_SUFFIX = ".codemcp-trash";

/** A state in which nothing may be removed. */
export class Refusal extends Error {}

/** Advisory size policy. It never triggers any action. */
export function advise(bytes) {
  if (bytes < 30 * GiB) return { level: "keep", message: "Below 30 GiB: keep the cache." };
  if (bytes <= 50 * GiB) return { level: "report", message: "30-50 GiB: worth watching, no action needed." };
  if (bytes <= 80 * GiB) return { level: "propose", message: "Above 50 GiB: consider selective pruning (pnpm cache:prune:dry-run)." };
  return { level: "urgent", message: "Above 80 GiB: review the cache (pnpm cache:prune:dry-run) before large builds." };
}

const crateName = (name) => name.replaceAll("-", "_");

// Fingerprint file stem prefix -> target kind. Longer prefixes come first.
const STEMS = [
  ["test-integration-test-", "test"],
  ["test-example-", "example"],
  ["test-bench-", "bench"],
  ["test-lib-", "lib"],
  ["test-bin-", "bin"],
  ["run-build-script-", "custom-build"],
  ["build-script-", "custom-build"],
  ["example-", "example"],
  ["bench-", "bench"],
  ["lib-", "lib"],
  ["bin-", "bin"],
];
const LIB_KINDS = new Set(["lib", "rlib", "dylib", "cdylib", "staticlib", "proc-macro"]);

/** Current targets from a full `cargo metadata` document. */
function targetIndex(metadata) {
  const members = new Set(metadata.workspace_members);
  const workspace = new Map();
  const crates = new Set();
  for (const pkg of metadata.packages) {
    const targets = new Set();
    for (const target of pkg.targets) {
      crates.add(crateName(target.name));
      for (const kind of target.kind) targets.add(`${LIB_KINDS.has(kind) ? "lib" : kind}:${crateName(target.name)}`);
    }
    if (members.has(pkg.id)) workspace.set(pkg.name, targets);
  }
  return { workspace, crates };
}

/** `{ kind, name }` recorded by one fingerprint file, `null` if the file is not recognized. */
function parseStem(file) {
  const stem = file.replace(/^(dep|output)-/, "").replace(/\.json$/, "");
  const match = STEMS.find(([prefix]) => stem.startsWith(prefix));
  return match ? { kind: match[1], name: crateName(stem.slice(match[0].length)) } : null;
}

async function list(dir) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function statOrNull(path) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** A directory the plan descends through must be a real directory, never a link or junction. */
async function realDirectory(path) {
  const stats = await statOrNull(path);
  if (!stats) return false;
  if (stats.isSymbolicLink() || !stats.isDirectory()) throw new Refusal(`refusing linked or non-directory path: ${path}`);
  return true;
}

/** Files under `root` with their sizes and identities, plus every link found. */
async function inspect(root) {
  const found = { files: [], links: [], latest: 0n };
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop();
    const entries = await list(dir);
    await Promise.all(
      entries.map(async (entry) => {
        const path = join(dir, entry.name);
        const stats = await statOrNull(path);
        if (!stats) return;
        if (stats.mtimeNs > found.latest) found.latest = stats.mtimeNs;
        if (stats.isSymbolicLink()) found.links.push(path);
        else if (stats.isDirectory()) pending.push(path);
        else found.files.push({ path, size: Number(stats.size), identity: `${stats.dev}:${stats.ino}`, links: Number(stats.nlink) });
      }),
    );
  }
  return found;
}

const bytesOf = (found) => found.files.reduce((sum, file) => sum + file.size, 0);

/** What the plan id records about one candidate, and what must still hold just before it is removed. */
function digestOf(targetDir, path, reason, found) {
  const rel = (file) => relative(targetDir, file).split(sep).join("/");
  return [rel(path), reason, found.files.map((file) => `${rel(file.path)}:${file.size}`).sort(), String(found.latest)];
}

/** Profile directories (`debug`, `release`, `<triple>/debug`, …) of a target directory. */
async function profileDirs(targetDir) {
  const profiles = [];
  const isProfile = (names) => names.some((name) => name === "build" || name === "incremental" || name === ".fingerprint");
  for (const entry of await list(targetDir)) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const dir = join(targetDir, entry.name);
    if (entry.isSymbolicLink()) throw new Refusal(`refusing linked directory in the target directory: ${dir}`);
    const children = await list(dir);
    if (isProfile(children.map((child) => child.name))) profiles.push(dir);
    else {
      for (const child of children) {
        const nested = join(dir, child.name);
        if (child.isDirectory() && isProfile((await list(nested)).map((item) => item.name))) profiles.push(nested);
      }
    }
  }
  return profiles.sort();
}

async function trackedFiles(targetDir) {
  try {
    // The C locale keeps the "not a git repository" message below in English.
    const { stdout } = await exec("git", ["-C", targetDir, "ls-files", "-z"], { maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } });
    return stdout.split("\0").filter(Boolean);
  } catch (error) {
    if (/not a git repository/i.test(error.stderr ?? "")) return [];
    throw new Refusal(`cannot check for tracked files: ${error.stderr || error.message}`);
  }
}

/**
 * Throws a {@link Refusal} unless the target directory is this workspace's own and recognized, so
 * that it may be pruned or cleaned. Returns `false` if it does not exist.
 */
async function checkRoot(targetDir, workspaceRoot) {
  const own = relative(join(workspaceRoot, "target"), targetDir);
  if (own !== "") throw new Refusal(`${targetDir} is not this workspace's own target directory; a shared or redirected directory has ambiguous ownership`);
  if (!(await realDirectory(targetDir))) return false;
  if (!(await statOrNull(join(targetDir, "CACHEDIR.TAG")))) throw new Refusal(`unrecognized layout: ${targetDir} has no CACHEDIR.TAG`);
  return true;
}

/**
 * The reviewable prune plan. `candidates` are removable, `refused` were candidates that must not be
 * touched, `variants` are superseded builds of current targets that are only reported.
 */
export async function buildPlan(options) {
  return (await survey(options)).plan;
}

/** The plan plus the digest entry of every candidate, by candidate path. */
async function survey({ targetDir, metadata }) {
  targetDir = resolve(targetDir);
  const plan = { targetDir, candidates: [], refused: [], unproven: {}, variants: [], reclaimableBytes: 0, id: "" };
  const { workspace, crates } = targetIndex(metadata);
  const exists = await checkRoot(targetDir, resolve(metadata.workspace_root));
  const tracked = exists ? (await trackedFiles(targetDir)).map((path) => resolve(targetDir, path)) : [];
  const identities = new Map();
  const variants = new Map();
  const digests = new Map();
  const rel = (path) => relative(targetDir, path).split(sep).join("/");

  const skip = (reason) => (plan.unproven[reason] = (plan.unproven[reason] ?? 0) + 1);
  const variant = (key, bytes) => {
    const group = variants.get(key) ?? { count: 0, bytes: 0 };
    group.count += 1;
    group.bytes += bytes;
    variants.set(key, group);
  };
  /** Adds `path` as a candidate unless it holds links or tracked files. */
  const propose = (path, reason, detail, found) => {
    if (found.links.length > 0) return plan.refused.push({ path: rel(path), reason: `contains a link or junction: ${rel(found.links[0])}` });
    if (tracked.some((file) => file.startsWith(path + sep))) return plan.refused.push({ path: rel(path), reason: "contains files tracked by git" });
    const bytes = bytesOf(found);
    plan.candidates.push({ path: rel(path), reason, detail, files: found.files.length, bytes });
    digests.set(rel(path), digestOf(targetDir, path, reason, found));
    for (const file of found.files) {
      const seen = identities.get(file.identity) ?? { size: file.size, links: file.links, removed: 0 };
      seen.removed += 1;
      identities.set(file.identity, seen);
    }
  };

  const unit = async (profile, pkg, path, targets) => {
    const entries = await list(path);
    const fingerprint = entries.find((entry) => entry.name === "fingerprint");
    if (fingerprint?.isSymbolicLink()) return plan.refused.push({ path: rel(path), reason: "fingerprint is a link or junction" });
    const files = fingerprint ? await list(join(path, "fingerprint")) : [];
    const names = files.filter((file) => file.name !== "invoked.timestamp").map((file) => file.name);
    const parsed = names.map(parseStem);
    const known = parsed.filter(Boolean);
    if (known.length === 0) return skip(names.length === 0 ? "no recorded target" : "unrecognized fingerprint");
    const gone = known.filter((target) => !targets.has(`${target.kind}:${target.name}`));
    if (gone.length === 0) {
      const found = await inspect(path);
      const stem = names.find((name) => !/^(dep|output)-|\.json$/.test(name)) ?? names[0];
      return variant(`${rel(profile)}\0${pkg}\0${stem.replace(/^(dep|output)-|\.json$/g, "")}`, bytesOf(found));
    }
    const unexpected = entries.find((entry) => !(["fingerprint", "out", "run"].includes(entry.name) && !entry.isFile()));
    if (gone.length !== known.length || parsed.length !== known.length || unexpected || files.some((file) => !file.isFile())) {
      return plan.refused.push({ path: rel(path), reason: "unexpected files next to an obsolete target" });
    }
    propose(path, "removed-target", `${pkg}: ${gone[0].kind} target ${gone[0].name} no longer exists`, await inspect(path));
  };

  for (const profile of exists ? await profileDirs(targetDir) : []) {
    await realDirectory(profile);
    if (await statOrNull(join(profile, ".fingerprint"))) throw new Refusal(`unrecognized layout: ${rel(profile)}/.fingerprint (another Cargo version)`);
    const build = join(profile, "build");
    if (await realDirectory(build)) {
      for (const entry of await list(build)) {
        const packageDir = join(build, entry.name);
        if (!entry.isDirectory()) throw new Refusal(`unrecognized layout: ${rel(packageDir)} is not a package directory`);
        const units = await list(packageDir);
        const odd = units.find((item) => !/^[0-9a-f]{16}(\.codemcp-trash)?$/.test(item.name) || !(item.isDirectory() || item.isSymbolicLink()));
        if (odd) throw new Refusal(`unrecognized layout: ${rel(join(packageDir, odd.name))}`);
        const targets = workspace.get(entry.name);
        for (const item of units) {
          const path = join(packageDir, item.name);
          if (item.isSymbolicLink()) plan.refused.push({ path: rel(path), reason: "is a link or junction" });
          else if (item.name.endsWith(TRASH_SUFFIX)) propose(path, "interrupted-removal", "left by an interrupted prune", await inspect(path));
          else if (targets) await unit(profile, entry.name, path, targets);
        }
      }
    }
    const incremental = join(profile, "incremental");
    if (!(await realDirectory(incremental))) continue;
    for (const entry of await list(incremental)) {
      const path = join(incremental, entry.name);
      if (entry.isSymbolicLink()) {
        plan.refused.push({ path: rel(path), reason: "is a link or junction" });
        continue;
      }
      const match = /^(.+)-[0-9a-z]+(\.codemcp-trash)?$/.exec(entry.name);
      if (!entry.isDirectory() || !match) throw new Refusal(`unrecognized layout: ${rel(path)}`);
      const [, crate, trash] = match;
      const found = await inspect(path);
      if (trash) propose(path, "interrupted-removal", "left by an interrupted prune", found);
      else if (crates.has(crate)) variant(`${rel(profile)}\0incremental\0${crate}`, bytesOf(found));
      else if ((await list(path)).some((item) => !(item.name.startsWith("s-") && (item.isDirectory() || item.name.endsWith(".lock"))))) {
        plan.refused.push({ path: rel(path), reason: "unexpected files in an incremental directory" });
      } else propose(path, "orphaned-incremental", `no current target is named ${crate}`, found);
    }
  }

  for (const [key, group] of variants) {
    if (group.count < 2) continue;
    const [profile, owner, target] = key.split("\0");
    plan.variants.push({ profile, owner, target, count: group.count, bytes: group.bytes });
  }
  plan.variants.sort((a, b) => b.bytes - a.bytes);
  plan.candidates.sort((a, b) => a.path.localeCompare(b.path));
  // Removing one name of a hard-linked file frees nothing while another name survives.
  for (const file of identities.values()) if (file.removed >= file.links) plan.reclaimableBytes += file.size;
  plan.id = createHash("sha256").update(JSON.stringify([targetDir, plan.candidates.map((candidate) => digests.get(candidate.path))])).digest("hex").slice(0, 16);
  return { plan, digests };
}

const BUILD_PROCESSES = new Set(["cargo", "rustc", "rustdoc", "clippy-driver", "cargo-clippy"]);

/** Names of running Cargo and compiler processes. */
export async function runningBuilds() {
  try {
    const windows = process.platform === "win32";
    const { stdout } = windows ? await exec("tasklist", ["/FO", "CSV", "/NH"], { maxBuffer: 16 * 1024 * 1024 }) : await exec("ps", ["-A", "-o", "comm="], { maxBuffer: 16 * 1024 * 1024 });
    const names = stdout.split(/\r?\n/).map((line) => {
      const name = windows ? (line.split('","')[0] ?? "").replace(/^"/, "").replace(/\.exe$/i, "") : line.trim().split("/").at(-1);
      return name.toLowerCase();
    });
    return [...new Set(names.filter((name) => BUILD_PROCESSES.has(name)))];
  } catch (error) {
    throw new Refusal(`cannot check for running builds: ${error.message}`);
  }
}

export async function assertIdle(running = runningBuilds) {
  const active = await running();
  if (active.length > 0) throw new Refusal(`a build is running (${active.join(", ")}); try again when it has finished`);
}

/**
 * `cargo clean` arguments for an explicit selection of packages and/or one profile. A selection is
 * mandatory, so this can never describe a full clean.
 */
export function cleanArgs(metadata, { packages = [], profile }) {
  if (packages.length === 0 && !profile) throw new Refusal("select what to clean: -p <package> and/or --profile <name>");
  const known = new Set(metadata.packages.map((pkg) => pkg.name));
  const unknown = packages.find((name) => !known.has(name));
  if (unknown !== undefined) throw new Refusal(`unknown package: ${unknown}`);
  if (profile !== undefined && !/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(profile)) throw new Refusal(`invalid profile name: ${profile}`);
  return ["clean", ...packages.flatMap((name) => ["-p", name]), ...(profile ? ["--profile", profile] : [])];
}

/**
 * Runs `cargo clean` for `args` after the user typed the command back, refusing a target directory
 * that prune would refuse. `cargo(args)` runs Cargo, `ask(question)` reads one line. Returns whether
 * anything was run.
 */
export async function confirmedClean({ args, targetDir, workspaceRoot, cargo, ask, running = runningBuilds }) {
  await checkRoot(resolve(targetDir), resolve(workspaceRoot));
  await assertIdle(running);
  await cargo([...args, "--dry-run"]);
  const phrase = `cargo ${args.join(" ")}`;
  if ((await ask(`This cleans ${resolve(targetDir)}\nType "${phrase}" to run it: `)).trim() !== phrase) return false;
  await assertIdle(running);
  await cargo(args);
  return true;
}

/**
 * Removes the candidates of the reviewed plan `planId`. The plan is recomputed first and nothing is
 * removed if it differs. Each unit is renamed before deletion, so an interrupted run is finished by
 * the next one.
 */
export async function executePlan({ targetDir, metadata, planId, running = runningBuilds, remove = (path) => rm(path, { recursive: true }), recheckMs = 2000 }) {
  await assertIdle(running);
  let checkedAt = Date.now();
  const { plan, digests } = await survey({ targetDir, metadata });
  if (plan.id !== planId) throw new Refusal(`the plan changed since it was reviewed (now ${plan.id}); run pnpm cache:prune:dry-run again`);
  const result = { removed: [], failed: [], removedBytes: 0 };
  for (const candidate of plan.candidates) {
    // Listing processes takes longer than removing a unit, so it is not repeated for every one.
    if (Date.now() - checkedAt >= recheckMs) {
      try {
        await assertIdle(running);
      } catch (error) {
        // Stop here, but still report what was already removed.
        result.failed.push({ path: candidate.path, reason: error.message });
        break;
      }
      checkedAt = Date.now();
    }
    const path = join(plan.targetDir, ...candidate.path.split("/"));
    try {
      // Revalidate right before acting: every directory on the way is real and the unit holds no link.
      let parent = plan.targetDir;
      for (const part of candidate.path.split("/")) await realDirectory((parent = join(parent, part)));
      const found = await inspect(path);
      const now = digestOf(plan.targetDir, path, candidate.reason, found);
      if (found.links.length > 0 || JSON.stringify(now) !== JSON.stringify(digests.get(candidate.path))) throw new Refusal("changed since the plan was made");
      const trash = path.endsWith(TRASH_SUFFIX) ? path : `${path}${TRASH_SUFFIX}`;
      if (trash !== path) await rename(path, trash);
      await remove(trash);
      result.removed.push(candidate.path);
      result.removedBytes += candidate.bytes;
    } catch (error) {
      result.failed.push({ path: candidate.path, reason: error.message });
    }
  }
  return result;
}
