// A job that may ask for an identity token can publish the extension, so it runs only programs pinned by pnpm-lock.yaml.
import { createRequire } from "node:module";

const { parse } = createRequire(import.meta.url)("yaml");

/** Commands that download and run a package the lock file does not know. */
const UNLOCKED = /\b(npx|pnpx|bunx|uvx|pipx)\b|\b(pnpm|yarn)\s+dlx\b|\bnpm\s+(exec|x|i|install)\b|\b(pnpm|yarn|bun)\s+(add|x)\b/;
const mayIssueToken = (permissions) => permissions === "write-all" || permissions?.["id-token"] === "write";

/** `job: command` for each unlocked program run by a job of this workflow that has `id-token: write`. */
export function unlockedPublishCommands(workflow) {
  const doc = parse(workflow);
  return Object.entries(doc.jobs ?? {}).filter(([, job]) => mayIssueToken(job.permissions ?? doc.permissions)).flatMap(([name, job]) =>
    (job.steps ?? []).flatMap((s) => String(s.run ?? "").split("\n")).filter((line) => UNLOCKED.test(line.replace(/^\s*#.*$/, ""))).map((line) => `${name}: ${line.trim()}`));
}
