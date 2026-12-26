// What the Bearer tokens tab does: validate the form, ask before rights grow or anything is cut off, call `tokens.*`, and show
// a new secret once through `reveal`. The secret is held in one local variable between the gateway's answer and that call; it
// never goes into the view, an error, a log or the shared state. No vscode import.
import { t } from "../i18n.js";
import { localTime, connectionLabel, isTokenFilter, scopeWords, type TokenEditorView, type TokensView } from "./presentation/tokens-page.js";
import { plain } from "./presentation/copy.js";
import type { TokenSave } from "./tokens-messages.js";
import { effectiveScopes, expansionOf, expiryAt, MAX_LIFETIME_MS, NAME_MAX, TOKEN_CONNECTIONS, TOKEN_SCOPES, type Expansion, type TokenExpiry } from "./tokens-rules.js";
import { parseToken, tokenErrorSlug, type ManagedToken, type TokenList } from "./tokens.js";

export interface TokensFlowDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  confirm(title: string, detail: string, button: string): Promise<boolean>;
  /** The only place a new secret goes: the one-time reveal dialog of the owner's surface (tokens-vscode.ts). */
  reveal(name: string, secret: string): Promise<void>;
  /** The list the page is showing, as last read from the gateway. */
  list(): TokenList | undefined;
  now(): number;
}

export type TokensActionId = "ui.tokens.new" | "ui.tokens.edit" | "ui.tokens.close" | "ui.tokens.filter" | "ui.tokens.revoke" | "ui.tokens.delete" | "ui.tokens.legacy" | "ui.tokens.reset";

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** A gateway refusal in the person's language; an unknown one keeps the gateway's own words. */
export function tokenErrorText(e: unknown): string {
  switch (tokenErrorSlug(e)) {
    case "invalid_name": return t("ui.tokens_flow.invalid_name", { max: NAME_MAX });
    case "invalid_scopes": return t("ui.tokens_flow.choose_a_permission");
    case "invalid_connections": return t("ui.tokens_flow.choose_a_connection");
    case "invalid_expiry": return t("ui.tokens_flow.invalid_expiry");
    case "no_effective_scope": return t("ui.tokens_flow.no_effective_scope");
    case "too_many": return t("ui.tokens_flow.limit_reached");
    case "unknown_token": return t("ui.tokens_flow.unknown_token");
    case "revoked": return t("ui.tokens_flow.revoked");
    case "still_active": return t("ui.tokens_flow.still_active");
    default: return plain(e instanceof Error ? e.message : t("common.request_failed"), 240);
  }
}

export class TokensFlow {
  private opened = 0;
  private saving = false;

  constructor(private readonly d: TokensFlowDeps) {}

  private find(id: string | undefined): ManagedToken | undefined {
    return this.d.list()?.tokens.find((x) => x.id === id);
  }

  /** Runs one button of the tab. Undefined means the target no longer exists; the view is unchanged when the person declines. */
  async act(action: TokensActionId, target: string | undefined, view: TokensView): Promise<TokensView | undefined> {
    switch (action) {
      case "ui.tokens.new": return { ...view, editor: { key: `new:${++this.opened}`, attempt: 0 } };
      case "ui.tokens.close": return { ...view, editor: undefined };
      case "ui.tokens.filter": return isTokenFilter(target) ? { ...view, filter: target } : undefined;
      case "ui.tokens.edit": {
        const token = this.find(target);
        return token && token.status !== "revoked" ? { ...view, editor: { key: `${token.id}:${++this.opened}`, id: token.id, attempt: 0 } } : undefined;
      }
      case "ui.tokens.revoke": {
        const token = this.find(target);
        if (!token || token.status === "revoked") return undefined;
        const name = plain(token.name, 64);
        if (await this.d.confirm(t("ui.tokens_flow.revoke_title", { name }), t("ui.tokens_flow.revoke_detail"), t("ui.tokens_flow.revoke_button"))) await this.d.gateway("tokens.revoke", { id: token.id });
        return view;
      }
      case "ui.tokens.delete": {
        const token = this.find(target);
        if (!token || (token.status !== "revoked" && token.status !== "expired")) return undefined;
        if (await this.d.confirm(t("ui.tokens_flow.delete_title", { name: plain(token.name, 64) }), t("ui.tokens_flow.delete_detail"), t("ui.tokens_flow.delete_button"))) await this.d.gateway("tokens.delete", { id: token.id });
        return view;
      }
      case "ui.tokens.legacy": {
        if (target !== "enable" && target !== "disable") return undefined;
        await (target === "enable" ? this.enableLegacy() : this.disableLegacy());
        return view;
      }
      case "ui.tokens.reset": {
        if (await this.d.confirm(t("ui.tokens_flow.reset_title"), t("ui.tokens_flow.reset_detail"), t("ui.tokens_flow.reset_button"))) await this.d.gateway("tokens.reset", { confirm: true });
        return view;
      }
    }
  }

  private async enableLegacy(): Promise<void> {
    if (await this.d.confirm(t("ui.tokens_flow.accept_legacy_title"), t("ui.tokens_flow.accept_legacy_detail"), t("ui.tokens_flow.accept_legacy_button"))) await this.d.gateway("tokens.legacy.configure", { accepted: true });
  }

  private async disableLegacy(): Promise<void> {
    if (!(await this.d.confirm(t("ui.tokens_flow.disable_legacy_title"), t("ui.tokens_flow.disable_legacy_detail"), t("ui.tokens_flow.disable_legacy_button")))) return;
    const noReplacement = (): Promise<boolean> => this.d.confirm(t("ui.tokens_flow.no_replacement_title"), t("ui.tokens_flow.no_replacement_detail"), t("ui.tokens_flow.disable_anyway_button"));
    const hasLocal = this.d.list()?.tokens.some((x) => x.connections.includes("local") && (x.status === "active" || x.status === "expiring")) === true;
    if (!hasLocal && !(await noReplacement())) return;
    try {
      await this.d.gateway("tokens.legacy.configure", { accepted: false, confirm: true, ...(hasLocal ? {} : { allowNoReplacement: true }) });
    } catch (e) {
      // The list on screen was stale: the replacement it showed has ended since.
      if (tokenErrorSlug(e) !== "no_replacement" || !(await noReplacement())) throw e;
      await this.d.gateway("tokens.legacy.configure", { accepted: false, confirm: true, allowNoReplacement: true });
    }
  }

  /** Creates or changes a token from the form. The form stays open with the reason when nothing was done. */
  async save(message: TokenSave, view: TokensView): Promise<TokensView> {
    const editor = view.editor;
    if (!editor || editor.id !== message.id || this.saving) return view;
    this.saving = true;
    try {
      const problem = await this.apply(message);
      const next: TokenEditorView = { ...editor, attempt: editor.attempt + 1 };
      if (problem === undefined) return { ...view, editor: undefined };
      if (problem === "") delete next.error; else next.error = problem;
      return { ...view, editor: next };
    } finally {
      this.saving = false;
    }
  }

  /** Undefined when done, "" when the person declined, otherwise why the form cannot be saved. */
  private async apply(message: TokenSave): Promise<string | undefined> {
    const list = this.d.list();
    if (!list) return t("presentation.tokens.tokens_could_not_be_read");
    const current = message.id === undefined ? undefined : this.find(message.id);
    if (message.id !== undefined && !current) return t("ui.tokens_flow.unknown_token");
    if (current?.status === "revoked") return t("ui.tokens_flow.revoked");
    const name = message.name.trim();
    if (name === "" || [...name].length > NAME_MAX || CONTROL.test(name)) return t("ui.tokens_flow.invalid_name", { max: NAME_MAX });
    const scopes = TOKEN_SCOPES.filter((s) => message.scopes.includes(s));
    const connections = TOKEN_CONNECTIONS.filter((c) => message.connections.includes(c));
    if (scopes.length === 0 || scopes.length !== new Set(message.scopes).size) return t("ui.tokens_flow.choose_a_permission");
    if (connections.length === 0 || connections.length !== new Set(message.connections).size) return t("ui.tokens_flow.choose_a_connection");
    const expiry = message.expiry ?? undefined;
    const now = this.d.now();
    if (expiry === undefined && !current) return t("ui.tokens_flow.invalid_expiry");
    if (expiry !== undefined) {
      const at = expiryAt(expiry, now);
      if (at <= now || at - now > MAX_LIFETIME_MS) return t("ui.tokens_flow.invalid_expiry");
    }
    const rules = { limits: list.limits, denied: list.workspace.denied };
    if (connections.every((c) => effectiveScopes(scopes, c, rules).length === 0)) return t("ui.tokens_flow.no_effective_scope");
    try {
      if (current) return await this.update(current, { name, scopes, connections, expiry }, now);
      const answer = await this.d.gateway("tokens.create", { name, scopes, connections, expiry });
      const secret = answer["secret"];
      if (typeof secret !== "string" || secret === "" || !parseToken(answer["token"])) return t("ui.tokens_flow.unreadable_answer");
      await this.d.reveal(name, secret);
      return undefined;
    } catch (e) {
      return tokenErrorText(e);
    }
  }

  private async update(current: ManagedToken, next: { name: string; scopes: ManagedToken["scopes"]; connections: ManagedToken["connections"]; expiry: TokenExpiry | undefined }, now: number): Promise<string | undefined> {
    const payload = { id: current.id, name: next.name, scopes: next.scopes, connections: next.connections, ...(next.expiry ? { expiry: next.expiry } : {}) };
    const expansion = expansionOf(current, next, now);
    if (expansion && !(await this.confirmExpansion(current.name, expansion))) return "";
    try {
      await this.d.gateway("tokens.update", { ...payload, ...(expansion ? { confirmExpansion: true } : {}) });
    } catch (e) {
      // The gateway saw growth this editor did not (its record changed since the list was read): ask, then say so.
      if (tokenErrorSlug(e) !== "confirmation_required" || expansion) throw e;
      if (!(await this.confirmExpansion(current.name, { scopes: [], connections: [] }))) return "";
      await this.d.gateway("tokens.update", { ...payload, confirmExpansion: true });
    }
    return undefined;
  }

  private confirmExpansion(name: string, more: Expansion): Promise<boolean> {
    const lines = [
      ...(more.scopes.length > 0 ? [t("ui.tokens_flow.adds_permissions", { scopes: scopeWords(more.scopes) })] : []),
      ...(more.connections.length > 0 ? [t("ui.tokens_flow.adds_connections", { connections: more.connections.map(connectionLabel).join(", ") })] : []),
      ...(more.laterExpiry !== undefined ? [t("ui.tokens_flow.expires_later", { date: localTime(more.laterExpiry) })] : []),
      t("ui.tokens_flow.expansion_applies_to_clients"),
    ];
    return this.d.confirm(t("ui.tokens_flow.expand_title", { name: plain(name, 64) }), lines.join("\n"), t("ui.tokens_flow.expand_button"));
  }
}
