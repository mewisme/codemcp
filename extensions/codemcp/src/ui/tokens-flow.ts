// What the Bearer tokens tab does besides its form editor (editors/kinds/bearer.ts): open that editor, filter, and ask before
// anything is cut off (revoke, delete, the system token, a damaged store). No vscode import.
import { t } from "../i18n.js";
import { isTokenFilter, type TokensView } from "./presentation/tokens-page.js";
import { plain } from "./presentation/copy.js";
import { NAME_MAX } from "./tokens-rules.js";
import { tokenErrorSlug, type ManagedToken, type TokenList } from "./tokens.js";

export interface TokensFlowDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  confirm(title: string, detail: string, button: string): Promise<boolean>;
  /** Opens the form editor: a new token, or the one with this id. */
  open(id?: string): Promise<void>;
  /** The list the page is showing, as last read from the gateway. */
  list(): TokenList | undefined;
}

export type TokensActionId = "ui.tokens.new" | "ui.tokens.edit" | "ui.tokens.filter" | "ui.tokens.showSaved" | "ui.tokens.revoke" | "ui.tokens.delete" | "ui.tokens.legacy" | "ui.tokens.reset";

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
  constructor(private readonly d: TokensFlowDeps) {}

  private find(id: string | undefined): ManagedToken | undefined {
    return this.d.list()?.tokens.find((x) => x.id === id);
  }

  /** Runs one button of the tab. Undefined means the target no longer exists; the view is unchanged when the person declines. */
  async act(action: TokensActionId, target: string | undefined, view: TokensView): Promise<TokensView | undefined> {
    switch (action) {
      case "ui.tokens.new":
        await this.d.open();
        return view;
      case "ui.tokens.filter": return isTokenFilter(target) ? { filter: target } : undefined;
      case "ui.tokens.showSaved": return view.saved ? { ...view, saved: { id: view.saved.id, show: true } } : view;
      case "ui.tokens.edit": {
        const token = this.find(target);
        if (!token || token.status === "revoked") return undefined;
        await this.d.open(token.id);
        return view;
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
}
