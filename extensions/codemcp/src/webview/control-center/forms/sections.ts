// Presentation-only groups for host-resolved fields. These names NEVER grant
// setting access: only the host's actual ResolvedForm.fields can be rendered and saved.
// Keep grouping separate from the protocol and from draft/secret state.
import { t } from "../../../lib/i18n";
import type { ResolvedField, ResolvedForm } from "../../../ui/forms/types";

interface SectionSpec {
  id: string;
  label: () => string;
  description?: () => string;
  fields: readonly string[];
}

export interface SettingsSection {
  id: string;
  title?: string;
  description?: string;
  fields: ResolvedField[];
}

const sections: Record<string, readonly SectionSpec[]> = {
  "managed.config": [
    { id: "identity", label: () => t("web.forms.sections.identity"), description: () => t("web.forms.sections.how_the_connector_appears_in_chatgpt"),
      fields: ["managed.connectorName", "managed.connectorAppId"] },
    { id: "browser", label: () => t("web.forms.sections.browser"), description: () => t("web.forms.sections.choose_where_managed_agents_sign_in"),
      fields: ["managed.adapter", "managed.userDataDir"] },
    { id: "execution", label: () => t("web.forms.sections.execution"), description: () => t("web.forms.sections.limits_for_concurrent_managed_agents"),
      fields: ["managed.maxAgents"] },
  ],
  "connection.openai": [
    { id: "connection", label: () => t("web.forms.sections.connection"), fields: ["openai.enabled", "openai.tunnelId"] },
    { id: "credential", label: () => t("web.forms.sections.credentials"), fields: ["openai.apiKey"] },
  ],
  "connection.named": [
    { id: "connection", label: () => t("web.forms.sections.tunnel"), fields: ["cloudflare.named.token", "cloudflare.named.hostname", "cloudflare.named.enabled"] },
    { id: "authentication", label: () => t("web.forms.sections.authentication"), fields: ["cloudflare.named.authMode", "cloudflare.named.teamDomain", "cloudflare.named.audience"] },
    { id: "access", label: () => t("web.forms.sections.access_policy"), fields: ["cloudflare.named.allowedCallers", "cloudflare.named.scopes", "cloudflare.named.allowedOrigins"] },
  ],
  "settings.runtimes": [
    { id: "bun", label: () => t("web.forms.sections.bun"), fields: ["eval.bun.enabled", "eval.bun.releaseChannel", "eval.bun.version"] },
    { id: "python", label: () => t("web.forms.sections.python"), fields: ["eval.python.enabled", "eval.python.interpreter"] },
    { id: "downloads", label: () => t("web.forms.sections.downloads"), fields: ["assets.autoDownload", "assets.updateCheckIntervalHours", "assets.maxCacheSizeMB"] },
  ],
  "settings.terminal": [
    { id: "cleanup", label: () => t("web.forms.sections.cleanup"), fields: ["terminal.cleanup.enabled", "terminal.cleanup.maxCompleted", "terminal.cleanup.successTtlMinutes", "terminal.cleanup.failureTtlMinutes", "terminal.cleanup.onDeactivate"] },
    { id: "display", label: () => t("web.forms.sections.display"), fields: ["terminal.reveal"] },
  ],
  "settings.logs": [
    { id: "recording", label: () => t("web.forms.sections.logging"), fields: ["logs.enabled", "logs.logInput"] },
    { id: "retention", label: () => t("web.forms.sections.retention"), fields: ["logs.autoCleanup", "logs.retentionHours"] },
  ],
  "settings.general": [
    { id: "general", label: () => t("web.forms.sections.general"), fields: ["language", "approvals.timeoutSeconds"] },
    { id: "tools", label: () => t("web.forms.sections.developer_tools"), fields: ["ast.downloadGrammars"] },
  ],
  "settings.connections": [
    { id: "openai", label: () => t("web.forms.sections.openai"), fields: ["openai.enabled", "openai.tunnelId"] },
    { id: "local", label: () => t("web.forms.sections.local_mcp"), fields: ["localHttp.enabled"] },
    { id: "cloudflare", label: () => t("web.forms.sections.cloudflare"), fields: ["cloudflare.named.hostname", "cloudflare.named.enabled"] },
    { id: "access", label: () => t("web.forms.sections.access_policy"), fields: ["cloudflare.named.authMode", "cloudflare.named.teamDomain", "cloudflare.named.audience", "cloudflare.named.allowedCallers", "cloudflare.named.scopes", "cloudflare.named.allowedOrigins"] },
  ],
  "settings.browser": [
    { id: "mode", label: () => t("web.forms.sections.browser_mode"), fields: ["browser.backend"] },
    { id: "installed", label: () => t("web.forms.sections.installed_browser"), fields: ["browser.external.enabled", "browser.external.executablePath", "browser.headless"] },
    { id: "signin", label: () => t("web.forms.sections.sign_in_checks"), fields: ["providers.verifyInContext"] },
  ],
};

/** Group only fields actually supplied and visible in the current host snapshot.
 * Hidden conditional fields remain in the draft store; no group can fabricate them. */
export function sectionsForForm(form: Pick<ResolvedForm, "formId">, visible: readonly ResolvedField[]): SettingsSection[] {
  const specs = sections[form.formId];
  if (!specs || specs.length === 0) return [{ id: "main", fields: [...visible] }];
  const byId = new Map(visible.map((f) => [f.id, f]));
  const used = new Set<string>();
  const output: SettingsSection[] = [];
  for (const spec of specs) {
    const fields = spec.fields.flatMap((id) => {
      const field = byId.get(id);
      if (!field || used.has(id)) return [];
      used.add(id);
      return [field];
    });
    if (fields.length) output.push({
      id: spec.id, title: spec.label(), ...(spec.description ? { description: spec.description() } : {}), fields,
    });
  }
  const other = visible.filter((f) => !used.has(f.id));
  if (other.length) output.push({ id: "other", title: t("web.forms.sections.other_settings"), fields: other });
  return output;
}
