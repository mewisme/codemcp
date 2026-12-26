// The "Bearer tokens" tab of Authentication: the managed tokens (masked ids, lifecycle status, local times), the create and
// edit form, and the rotating system token older clients still use. Only metadata is here; a secret never enters a block.
import type { UiState } from "../models.js";
import { scopeInfo } from "../oauth.js";
import { TOKEN_CONNECTIONS, TOKEN_SCOPES, type TokenConnection, type TokenScope } from "../tokens-rules.js";
import { TOKEN_STATUSES, type ManagedToken, type TokenList, type TokenStatus } from "../tokens.js";
import { currentLanguage, t } from "../../i18n.js";
import type { Badge, Block, Item } from "./blocks.js";
import type { Button } from "./actions.js";
import { plain } from "./copy.js";

export type TokenFilter = TokenStatus | "all";
/** The open create (no `id`) or edit form. `key` is new each time it opens, so the page starts a fresh draft. */
export interface TokenEditorView { key: string; id?: string; attempt: number; error?: string }
export interface TokensView { filter: TokenFilter; editor?: TokenEditorView | undefined }
export const freshTokensView = (): TokensView => ({ filter: "all" });
export const isTokenFilter = (v: unknown): v is TokenFilter => v === "all" || (TOKEN_STATUSES as readonly unknown[]).includes(v);

/** The data of the form block: what the page needs to draw it and preview the effective rights. */
export interface TokenEditorModel {
  key: string;
  attempt: number;
  error?: string;
  id?: string;
  name: string;
  scopes: TokenScope[];
  connections: TokenConnection[];
  /** Local text of the current expiry (editing only): the form's default is to keep it. */
  currentExpiry?: string;
  scopeOptions: { id: TokenScope; label: string; high: boolean; ask: boolean }[];
  limits: Record<TokenConnection, TokenScope[]>;
  denied: TokenScope[];
}

export const localTime = (ms: number): string => new Date(ms).toLocaleString(currentLanguage(), { dateStyle: "medium", timeStyle: "short" });

export function statusBadge(status: TokenStatus): Badge {
  switch (status) {
    case "active": return { label: t("presentation.tokens.active"), tone: "ok", icon: "pass" };
    case "expiring": return { label: t("presentation.tokens.expiring_soon"), tone: "warn", icon: "warning" };
    case "expired": return { label: t("presentation.tokens.expired"), tone: "neutral", icon: "clock" };
    case "revoked": return { label: t("presentation.tokens.revoked"), tone: "neutral", icon: "circle-slash" };
  }
}

export function connectionLabel(c: TokenConnection): string {
  switch (c) {
    case "local": return t("presentation.tokens.local");
    case "remote": return t("presentation.tokens.quick_tunnel");
    case "named": return t("presentation.tokens.named_tunnel");
  }
}
export const scopeWords = (scopes: readonly string[]): string => scopes.map((s) => scopeInfo(s).word).join(", ");

function remaining(token: ManagedToken, now: number): string {
  if (token.status === "revoked") return t("presentation.tokens.revoked_at", { date: localTime(token.revokedAtUnixMs ?? now) });
  if (token.status === "expired") return t("presentation.tokens.expired_at", { date: localTime(token.expiresAtUnixMs) });
  const left = token.expiresAtUnixMs - now;
  if (left >= 2 * 86_400_000) return t("presentation.tokens.days_left", { count: Math.floor(left / 86_400_000) });
  if (left >= 3_600_000) return t("presentation.tokens.hours_left", { count: Math.floor(left / 3_600_000) });
  return t("presentation.tokens.under_an_hour_left");
}

function item(token: ManagedToken, now: number): Item {
  const live = token.status === "active" || token.status === "expiring";
  const effective = TOKEN_SCOPES.filter((s) => TOKEN_CONNECTIONS.some((c) => token.effective[c].includes(s)));
  const narrowed = live && effective.length !== token.scopes.length;
  const edit: Button = { label: t("presentation.tokens.edit"), icon: "edit", action: "ui.tokens.edit", target: token.id };
  // One visible command per state: edit a live token (Revoke waits in its menu and is confirmed by name), remove an ended
  // one. A revoked token cannot be edited; an expired one still can, from its menu.
  const remove: Button = live
    ? { label: t("presentation.tokens.revoke"), icon: "circle-slash", action: "ui.tokens.revoke", target: token.id, danger: true }
    : { label: t("presentation.tokens.delete"), icon: "trash", action: "ui.tokens.delete", target: token.id, danger: true };
  const commands = live ? { actions: [edit], menu: [remove] } : { actions: [remove], ...(token.status === "expired" ? { menu: [edit] } : {}) };
  return {
    id: `token.${token.id}`,
    title: plain(token.name, 64),
    subtitle: [scopeWords(token.scopes), token.connections.map(connectionLabel).join(", "), remaining(token, now)].join(" · "),
    status: statusBadge(token.status),
    // The id's last four characters tell two tokens apart and are nothing of the secret.
    meta: [`…${token.id.slice(-4)}`, t("presentation.tokens.expires_on", { date: localTime(token.expiresAtUnixMs) }), token.lastUsedAtUnixMs === null ? t("presentation.tokens.never_used") : t("presentation.tokens.last_used_at", { date: localTime(token.lastUsedAtUnixMs) })],
    ...(narrowed ? { text: effective.length > 0 ? t("presentation.tokens.effective_now", { scopes: scopeWords(effective) }) : t("presentation.tokens.no_effective_rights_now") } : {}),
    ...commands,
  };
}

function editorBlocks(list: TokenList, editor: TokenEditorView): Block[] | undefined {
  const token = editor.id === undefined ? undefined : list.tokens.find((x) => x.id === editor.id && x.status !== "revoked");
  if (editor.id !== undefined && !token) return undefined;
  const model: TokenEditorModel = {
    key: editor.key,
    attempt: editor.attempt,
    ...(editor.error !== undefined ? { error: editor.error } : {}),
    ...(token ? { id: token.id, currentExpiry: localTime(token.expiresAtUnixMs) } : {}),
    name: token ? plain(token.name, 64) : "",
    scopes: token ? token.scopes : ["read"],
    connections: token ? token.connections : ["local"],
    scopeOptions: TOKEN_SCOPES.map((id) => ({ id, label: scopeInfo(id).word, high: scopeInfo(id).high, ask: list.workspace.ask.includes(id) })),
    limits: list.limits,
    denied: list.workspace.denied,
  };
  return [{ t: "heading", text: token ? t("presentation.tokens.edit_token") : t("presentation.tokens.create_token"), level: 2 }, { t: "tokenEditor", editor: model }];
}

function legacyBlocks(list: TokenList): Block[] {
  const { accepted, lastUsedAtUnixMs } = list.legacy;
  const hasLocal = list.tokens.some((x) => x.connections.includes("local") && (x.status === "active" || x.status === "expiring"));
  return [
    { t: "heading", text: t("presentation.tokens.compatibility_with_older_clients"), level: 2 },
    { t: "rows", label: t("presentation.tokens.compatibility_with_older_clients"), items: [{
      id: "tokens.legacy", icon: "lock", title: t("presentation.tokens.system_token"),
      text: `${t("presentation.tokens.managed_by_the_gateway_rotates")} · ${lastUsedAtUnixMs === null ? t("presentation.tokens.never_used") : t("presentation.tokens.last_used_at", { date: localTime(lastUsedAtUnixMs) })}`,
      status: accepted ? { label: t("presentation.tokens.accepted"), tone: "warn", icon: "warning" } : { label: t("presentation.tokens.disabled"), tone: "ok", icon: "pass" },
    }] },
    { t: "disclosure", summary: t("presentation.tokens.how_to_move_off_the_system_token"), blocks: [
      { t: "steps", label: t("presentation.tokens.how_to_move_off_the_system_token"), items: [t("presentation.tokens.step_create"), t("presentation.tokens.step_replace"), t("presentation.tokens.step_check"), t("presentation.tokens.step_disable")] },
      ...(accepted && !hasLocal ? [{ t: "text", tone: "warn", small: true, text: t("presentation.tokens.no_local_replacement_yet") } as Block] : []),
      { t: "buttons", label: t("presentation.tokens.system_token"), items: [accepted
        ? { label: t("presentation.tokens.disable_system_token"), icon: "circle-slash", action: "ui.tokens.legacy", target: "disable", danger: true }
        : { label: t("presentation.tokens.accept_system_token_again"), icon: "key", action: "ui.tokens.legacy", target: "enable" }] },
    ] },
    { t: "text", small: true, text: accepted ? t("presentation.tokens.check_clients_before_switching") : t("presentation.tokens.system_token_is_refused") },
  ];
}

export function tokensBlocks(st: UiState, view: TokensView): Block[] {
  const list = st.tokens;
  const failed: Block[] = st.tokensError !== undefined ? [{ t: "banner", tone: "error", icon: "error", title: t("presentation.tokens.tokens_could_not_be_read"), text: plain(st.tokensError, 240) }] : [];
  if (!list) return failed.length > 0 ? failed : [{ t: "text", small: true, text: t("common.loading") }];
  if (list.storageError !== null) {
    return [...failed, { t: "banner", tone: "error", icon: "error", title: t("presentation.tokens.token_store_is_damaged"), text: plain(`${t("presentation.tokens.every_token_is_refused")} ${list.storageError}`, 300), actions: [{ label: t("presentation.tokens.reset_token_store"), action: "ui.tokens.reset", danger: true }] }];
  }
  if (view.editor) {
    const editing = editorBlocks(list, view.editor);
    if (editing) return [...failed, ...editing];
  }
  const shown = view.filter === "all" ? list.tokens : list.tokens.filter((x) => x.status === view.filter);
  const options = [{ value: "all", label: t("presentation.tokens.all_statuses") }, ...TOKEN_STATUSES.map((s) => ({ value: s, label: statusBadge(s).label }))];
  return [
    ...failed,
    { t: "heading", text: t("presentation.tokens.tokens_by_application"), level: 2 },
    { t: "text", small: true, text: t("presentation.tokens.each_token_has_its_own_rights") },
    ...(list.localHttp.auth === "none" ? [{ t: "text", tone: "warn", small: true, text: t("presentation.tokens.local_auth_is_off") } as Block] : []),
    { t: "toolbar", label: t("presentation.tokens.token_list_controls"), pickers: [{ id: "token-status", label: t("presentation.tokens.status_filter"), value: view.filter, action: "ui.tokens.filter", options }], buttons: [{ label: t("presentation.tokens.create_token"), icon: "add", action: "ui.tokens.new", primary: true }] },
    { t: "list", label: t("presentation.tokens.tokens_by_application"), items: shown.map((x) => item(x, list.nowUnixMs)), empty: view.filter === "all"
      ? { title: t("presentation.tokens.no_tokens_yet"), text: t("presentation.tokens.create_one_per_application") }
      : { title: t("presentation.tokens.no_tokens_with_this_status"), text: t("presentation.tokens.choose_another_status") } },
    ...legacyBlocks(list),
  ];
}
