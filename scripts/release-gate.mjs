// Release gate: the tagged commit was tested. vscode-ci does not run for a push that only touches the paths below, so such a
// commit is accepted when its nearest ancestor with a green push run differs from it ONLY in those paths.
// Runs before `pnpm install`: only Node built-ins.
// usage: <green commit ids, one per line, on stdin> | node scripts/release-gate.mjs <commit>
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The `paths-ignore` of the push trigger of vscode-ci. */
const IGNORED = /^(CHANGELOG\.md|CONTRIBUTING\.md|CODE_OF_CONDUCT\.md|SECURITY\.md|SUPPORT\.md|\.local\/.*|\.github\/ISSUE_TEMPLATE\/.*|\.github\/CODEOWNERS)$/;

/** The green commit that vouches for `commit`, and the paths changed since it that CI would have tested. */
export function releaseGate(commit, green, cwd = process.cwd()) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const base = git("rev-list", "--first-parent", "-n", "200", commit).split("\n").find((sha) => sha !== "" && green.includes(sha));
  if (base === undefined) return { untested: [] };
  // Without --no-renames only the new name of a renamed file is listed, and the file CI depends on is gone unnoticed.
  const changed = git("diff", "--name-only", "--no-renames", "-z", base, commit).split("\0").filter(Boolean);
  return { base, untested: changed.filter((f) => !IGNORED.test(f)) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const commit = process.argv[2];
  if (!commit) throw new Error("usage: release-gate.mjs <commit>");
  const { base, untested } = releaseGate(commit, readFileSync(0, "utf8").split(/\s+/).filter(Boolean));
  if (base === undefined) {
    console.error("::error::No green vscode-ci run found at or before the tagged commit");
    process.exit(1);
  }
  if (untested.length > 0) {
    console.error(`::error::Files outside the CI-ignored set changed since the last green commit ${base}:\n${untested.join("\n")}`);
    process.exit(1);
  }
  console.log(base === commit ? `vscode-ci is green at ${commit}` : `Tagged commit differs from green ${base} only in CI-ignored paths`);
}
