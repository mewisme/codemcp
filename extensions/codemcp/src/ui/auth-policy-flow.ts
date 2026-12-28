// Saving the authentication switches: the gateway previews the change (what it would end, what stops it), the person confirms,
// and only then is it applied against the revision they saw. The gateway applies all or nothing, so a failure leaves the saved
// policy as it was. Turning authentication off is sent with `acknowledge` only after its own confirmation. No `vscode` import.
import { t } from "../i18n.js";
import { BLOCKER_KEYS, parseAuthPreview, type AuthChoice, type AuthPreview } from "./auth-policy.js";
import { noAuthRisk } from "./oauth.js";
import { blockerText, methodsText, routeName, warningText } from "./presentation/auth-text.js";
import { plain } from "./presentation/copy.js";

export interface AuthPolicyDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  confirm(title: string, detail: string, button: string): Promise<boolean>;
  /** Re-reads what the change can touch, so the page shows the gateway's answer. */
  refresh(): Promise<void>;
}

export type AuthSaveOutcome = { status: "applied" | "declined" } | { status: "failed"; error: string };

export function authErrorText(e: unknown): string {
  const message = e instanceof Error ? e.message : t("common.request_failed");
  const [, slug, rest] = /^([a-z_]+):\s*(.*)$/s.exec(message) ?? [];
  if (slug === "stale_revision" || slug === "issuer_changes") return t("ui.auth_policy.changed_elsewhere");
  if (slug === "oauth_failed") return t("ui.auth_policy.oauth_could_not_change", { detail: plain(rest ?? "", 200) });
  if (slug === "storage") return t("ui.auth_policy.could_not_be_saved", { detail: plain(rest ?? "", 200) });
  const blocker = BLOCKER_KEYS.find((k) => k === slug);
  return blocker ? blockerText(blocker) : plain(message, 240);
}

function confirmation(choice: AuthChoice, p: AuthPreview): string {
  const { oauth, bearer, anonymous } = p.sessions;
  const routes = p.after.routes.filter((r) => r.configured).map((r) => `${routeName(r.id)}: ${methodsText(r.effective)}`);
  return [
    ...(choice.requireAuth ? [] : [noAuthRisk(), t("ui.auth_policy.loopback_only")]),
    ...(routes.length > 0 && choice.requireAuth ? [t("ui.auth_policy.after_the_change", { routes: routes.join("; ") })] : []),
    oauth + bearer + anonymous > 0 ? t("ui.auth_policy.sessions_ended", { oauth, bearer, anonymous }) : t("ui.auth_policy.no_session_ended"),
    ...p.warnings.map(warningText),
  ].join("\n");
}

export async function saveAuthPolicy(d: AuthPolicyDeps, choice: AuthChoice, revision: number): Promise<AuthSaveOutcome> {
  const failed = async (error: string): Promise<AuthSaveOutcome> => {
    await d.refresh().catch(() => undefined);
    return { status: "failed", error };
  };
  const payload = { requireAuth: choice.requireAuth, oauth: choice.oauth, bearer: choice.bearer };
  try {
    const preview = parseAuthPreview(await d.gateway("auth.preview", payload));
    if (!preview) return await failed(t("ui.auth_policy.unreadable_answer"));
    if (preview.revision !== revision) return await failed(t("ui.auth_policy.changed_elsewhere"));
    if (preview.blockers.length > 0) return await failed(preview.blockers.map(blockerText).join(" "));
    const ok = await d.confirm(
      choice.requireAuth ? t("ui.auth_policy.apply_title") : t("ui.auth_policy.off_title"),
      confirmation(choice, preview),
      choice.requireAuth ? t("ui.auth_policy.apply_button") : t("ui.auth_policy.off_button"),
    );
    if (!ok) return { status: "declined" };
    await d.gateway("auth.apply", { ...payload, revision: preview.revision, ...(choice.requireAuth ? {} : { acknowledge: true }), ...(preview.warnings.some((w) => w.key === "issuer_changes") ? { confirmIssuerChange: true } : {}) });
  } catch (e) {
    return failed(authErrorText(e));
  }
  await d.refresh().catch(() => undefined);
  return { status: "applied" };
}
