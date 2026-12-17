/**
 * Moves the sign-ins of the old per-account browser profiles into the one shared agent profile. The gateway does the work (copy the
 * cookies, probe each account, delete the old profiles only when every probe saw a signed-in page); this half only asks the person
 * when something did not carry over.
 */
import { t } from "../i18n.js";

export interface MigrationDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** A question with several answers; `undefined` when the person dismissed it. */
  choose(message: string, detail: string, buttons: string[]): Promise<string | undefined>;
  info(message: string): void;
  log(line: string): void;
}

interface Result { name: string; reason: string }

/** What the gateway's reason code means to a person. A code that is not known is shown as it is: it is a short non-sensitive word. */
function reasonText(code: string): string {
  switch (code) {
    case "no_cookies": return t("ui.profile_migration.reason_no_sign_in");
    case "login_screen":
    case "no_composer": return t("ui.profile_migration.reason_signed_out");
    case "challenge": return t("ui.profile_migration.reason_challenge");
    default: return t("ui.profile_migration.reason_unknown", { code });
  }
}

function failures(r: Record<string, unknown>): Result[] {
  const rows = Array.isArray(r["results"]) ? (r["results"] as unknown[]) : [];
  return rows.flatMap((row): Result[] => {
    if (typeof row !== "object" || row === null) return [];
    const o = row as Record<string, unknown>;
    if (o["ok"] === true) return [];
    return [{ name: typeof o["name"] === "string" ? o["name"] : "?", reason: typeof o["reason"] === "string" ? o["reason"] : "failed" }];
  });
}

/** Runs the migration once for the attached gateway. Safe to call again: with nothing to move, or after the person chose to keep the old profiles, it does nothing. */
export async function migrateProfiles(d: MigrationDeps): Promise<void> {
  const r = await d.gateway("accounts.migrate", {});
  const state = r["state"];
  if (state === "done") {
    d.info(t("ui.profile_migration.moved"));
    return;
  }
  if (state !== "needs_decision") return;
  const problems = failures(r).map((f) => t("ui.profile_migration.problem", { name: f.name, reason: reasonText(f.reason) })).join(" ");
  const del = t("ui.profile_migration.delete_old_profiles");
  const keep = t("ui.profile_migration.keep_old_profiles");
  const answer = await d.choose(t("ui.profile_migration.sign_ins_were_not_moved"), t("ui.profile_migration.detail", { problems }), [del, keep]);
  if (answer === del) {
    const done = await d.gateway("accounts.migrateResolve", { action: "delete" });
    if (typeof done["leftover"] === "number" && done["leftover"] > 0) d.log(`${String(done["leftover"])} old browser profile(s) could not be deleted: a browser still uses them`);
    d.info(t("ui.profile_migration.deleted"));
  } else if (answer === keep) {
    await d.gateway("accounts.migrateResolve", { action: "keep" });
  }
  // Dismissed: nothing is decided and the question comes back the next time the browser program is announced.
}
