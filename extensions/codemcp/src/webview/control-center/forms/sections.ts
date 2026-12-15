// Presentation-only groups for host-resolved fields. These names NEVER grant
// setting access: only the host's actual ResolvedForm.fields can be rendered and saved.
// Keep grouping separate from the protocol and from draft/secret state.
import { tr } from "../../../lib/i18n";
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
    { id: "identity", label: () => tr("Identity"), description: () => tr("How the connector appears in ChatGPT."),
      fields: ["managed.connectorName", "managed.connectorAppId"] },
    { id: "browser", label: () => tr("Browser"), description: () => tr("Choose where managed agents sign in and work."),
      fields: ["managed.adapter", "managed.userDataDir"] },
    { id: "execution", label: () => tr("Execution"), description: () => tr("Limits for concurrent managed agents."),
      fields: ["managed.maxAgents"] },
  ],
  "connection.openai": [
    { id: "connection", label: () => tr("Connection"), fields: ["openai.enabled", "openai.tunnelId"] },
    { id: "credential", label: () => tr("Credentials"), fields: ["openai.apiKey"] },
  ],
  "connection.named": [
    { id: "connection", label: () => tr("Tunnel"), fields: ["cloudflare.named.token", "cloudflare.named.hostname", "cloudflare.named.enabled"] },
    { id: "authentication", label: () => tr("Authentication"), fields: ["cloudflare.named.authMode", "cloudflare.named.teamDomain", "cloudflare.named.audience"] },
    { id: "access", label: () => tr("Access policy"), fields: ["cloudflare.named.allowedCallers", "cloudflare.named.scopes", "cloudflare.named.allowedOrigins"] },
  ],
  "settings.runtimes": [
    { id: "bun", label: () => tr("Bun"), fields: ["eval.bun.enabled", "eval.bun.releaseChannel", "eval.bun.version"] },
    { id: "python", label: () => tr("Python"), fields: ["eval.python.enabled", "eval.python.interpreter"] },
    { id: "downloads", label: () => tr("Downloads"), fields: ["assets.autoDownload", "assets.updateCheckIntervalHours", "assets.maxCacheSizeMB"] },
  ],
  "settings.terminal": [
    { id: "cleanup", label: () => tr("Cleanup"), fields: ["terminal.cleanup.enabled", "terminal.cleanup.maxCompleted", "terminal.cleanup.successTtlMinutes", "terminal.cleanup.failureTtlMinutes", "terminal.cleanup.onDeactivate"] },
    { id: "display", label: () => tr("Display"), fields: ["terminal.reveal"] },
  ],
  "settings.logs": [
    { id: "recording", label: () => tr("Logging"), fields: ["logs.enabled", "logs.logInput"] },
    { id: "retention", label: () => tr("Retention"), fields: ["logs.autoCleanup", "logs.retentionHours"] },
  ],
  "settings.general": [
    { id: "general", label: () => tr("General"), fields: ["language", "approvals.timeoutSeconds"] },
    { id: "tools", label: () => tr("Developer tools"), fields: ["ast.downloadGrammars"] },
  ],
  "settings.connections": [
    { id: "openai", label: () => tr("OpenAI"), fields: ["openai.enabled", "openai.tunnelId"] },
    { id: "local", label: () => tr("Local MCP"), fields: ["localHttp.enabled"] },
    { id: "cloudflare", label: () => tr("Cloudflare"), fields: ["cloudflare.named.hostname", "cloudflare.named.enabled"] },
    { id: "access", label: () => tr("Access policy"), fields: ["cloudflare.named.authMode", "cloudflare.named.teamDomain", "cloudflare.named.audience", "cloudflare.named.allowedCallers", "cloudflare.named.scopes", "cloudflare.named.allowedOrigins"] },
  ],
  "settings.browser": [
    { id: "mode", label: () => tr("Browser mode"), fields: ["browser.backend"] },
    { id: "installed", label: () => tr("Installed browser"), fields: ["browser.external.enabled", "browser.external.executablePath", "browser.headless"] },
    { id: "signin", label: () => tr("Sign-in checks"), fields: ["providers.verifyInContext"] },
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
  if (other.length) output.push({ id: "other", title: tr("Other settings"), fields: other });
  return output;
}
