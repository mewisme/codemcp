// Cargo target directory maintenance: pnpm cache:stats | cache:prune:dry-run | cache:prune | cache:clean.
// Nothing here runs automatically, and no command performs a full `cargo clean`.
import { execFile, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { advise, assertIdle, buildPlan, cleanArgs, confirmedClean, executePlan, Refusal } from "./lib/cargo-cache.mjs";
import { cargoUsage, freeBytes } from "./lib/disk-usage.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GiB = 2 ** 30;
const USAGE = `usage: cargo-cache.mjs stats [--json]
       cargo-cache.mjs prune --dry-run [--json]
       cargo-cache.mjs prune --plan <id> [--json]
       cargo-cache.mjs clean [-p <package>]... [--profile <name>]`;

const size = (bytes) => (bytes >= GiB ? `${(bytes / GiB).toFixed(1)} GiB` : `${(bytes / 2 ** 20).toFixed(1)} MiB`);

/**
 * `cargo metadata`. Prune and clean need every dependency (Cargo downloads those of other platforms
 * that a build never fetched); `--no-deps` is enough to locate the target directory.
 */
async function cargoMetadata(...extra) {
  try {
    const { stdout } = await promisify(execFile)("cargo", ["metadata", "--format-version", "1", "--locked", ...extra], { cwd: root, maxBuffer: 256 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (error) {
    throw new Refusal(`cargo metadata failed: ${error.stderr?.trim() || error.message}`);
  }
}

function cargo(args) {
  return new Promise((done, fail) => {
    const child = spawn("cargo", args, { cwd: root, stdio: "inherit" });
    child.on("error", fail);
    child.on("close", (code) => (code === 0 ? done() : fail(new Error(`cargo ${args.join(" ")} exited with ${code}`))));
  });
}

const table = (entries) =>
  Object.entries(entries)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 12)
    .map(([name, bytes]) => `  ${size(bytes).padStart(10)}  ${name}`);

async function stats(json) {
  const targetDir = (await cargoMetadata("--no-deps")).target_directory;
  const usage = await cargoUsage(targetDir);
  const free = await freeBytes(root);
  const advice = advise(usage.uniqueBytes);
  if (json) return console.log(JSON.stringify({ targetDir, freeBytes: free, advice, ...usage }, null, 2));
  console.log(
    [
      `${targetDir}: ${size(usage.uniqueBytes)} on disk (${size(usage.logicalBytes)} logical, ${usage.files} files); ${size(free)} free`,
      advice.message,
      "By profile:",
      ...table(usage.byProfile),
      "By area:",
      ...table(usage.byArea),
      "Largest crates:",
      ...table(usage.byCrate),
    ].join("\n"),
  );
}

function describePlan(plan) {
  const lines = [`Prune plan ${plan.id} for ${plan.targetDir}`];
  lines.push(plan.candidates.length === 0 ? "Nothing is provably obsolete." : `Would remove ${plan.candidates.length} directories, reclaiming ${size(plan.reclaimableBytes)}:`);
  for (const item of plan.candidates) lines.push(`  ${item.path}  [${item.reason}] ${item.detail}; ${item.files} files, ${size(item.bytes)}`);
  if (plan.refused.length > 0) lines.push("Refused (left intact):", ...plan.refused.map((item) => `  ${item.path}: ${item.reason}`));
  const unproven = Object.entries(plan.unproven);
  if (unproven.length > 0) lines.push("Left intact because ownership cannot be proven:", ...unproven.map(([reason, count]) => `  ${count} units: ${reason}`));
  if (plan.variants.length > 0) {
    const total = plan.variants.reduce((sum, group) => sum + group.bytes, 0);
    lines.push(`Other builds of current targets, reported only (${plan.variants.length} groups, ${size(total)}), largest first:`);
    for (const group of plan.variants.slice(0, 10)) lines.push(`  ${size(group.bytes).padStart(10)}  ${group.count} x ${group.profile} ${group.owner} ${group.target}`);
  }
  if (plan.candidates.length > 0) lines.push(`To execute exactly this plan: pnpm cache:prune --plan ${plan.id}`);
  return lines.join("\n");
}

async function prune({ dryRun, planId, json }) {
  if (!dryRun && !planId) throw new Refusal("review a plan first: pnpm cache:prune:dry-run, then pnpm cache:prune --plan <id>");
  const metadata = await cargoMetadata();
  const targetDir = metadata.target_directory;
  if (dryRun) {
    await assertIdle();
    const plan = await buildPlan({ targetDir, metadata });
    return console.log(json ? JSON.stringify(plan, null, 2) : describePlan(plan));
  }
  const before = await freeBytes(root);
  const result = await executePlan({ targetDir, metadata, planId });
  const freedBytes = (await freeBytes(root)) - before;
  if (result.failed.length > 0) process.exitCode = 1;
  if (json) return console.log(JSON.stringify({ ...result, freedBytes }, null, 2));
  console.log([`Removed ${result.removed.length} directories (${size(result.removedBytes)}); free space changed by ${size(freedBytes)}.`, ...result.failed.map((item) => `  failed ${item.path}: ${item.reason}`)].join("\n"));
}

async function clean(selection) {
  const metadata = await cargoMetadata();
  const args = cleanArgs(metadata, selection);
  if (!process.stdin.isTTY) throw new Refusal("clean needs a typed confirmation in an interactive terminal");
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const confirmed = await confirmedClean({ args, targetDir: metadata.target_directory, workspaceRoot: metadata.workspace_root, cargo, ask: (question) => prompt.question(question) });
    if (!confirmed) console.log("Not confirmed; nothing was removed.");
  } finally {
    prompt.close();
  }
}

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv.filter((arg) => arg !== "--"),
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      "dry-run": { type: "boolean" },
      plan: { type: "string" },
      package: { type: "string", short: "p", multiple: true },
      profile: { type: "string" },
    },
  });
  const [command] = positionals;
  const accepted = { stats: ["json"], prune: ["json", "dry-run", "plan"], clean: ["package", "profile"] }[command];
  // A stray word or option (a package name without -p, say) must not silently widen what is removed.
  if (positionals.length !== 1 || !accepted || Object.keys(values).some((name) => !accepted.includes(name)) || (values["dry-run"] && values.plan)) throw new Refusal(USAGE);
  if (command === "stats") return stats(values.json);
  if (command === "prune") return prune({ dryRun: values["dry-run"], planId: values.plan, json: values.json });
  return clean({ packages: values.package, profile: values.profile });
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Refusal ? error.message : error);
  process.exitCode = 1;
}
