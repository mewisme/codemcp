// The form editor of a managed bearer token: create one, or change the one with this id. The host checks every value again,
// asks before rights grow and shows a new secret once; the gateway has the last word. Nothing here holds a secret.
import { t } from "../../../i18n.js";
import { scopeInfo } from "../../oauth.js";
import { plain } from "../../presentation/copy.js";
import { connectionLabel, localTime, scopeWords } from "../../presentation/tokens-page.js";
import { tokenErrorText } from "../../tokens-flow.js";
import { effectiveScopes, EXPIRY_PRESETS, expansionOf, expiryAt, MAX_LIFETIME_MS, NAME_MAX, TOKEN_CONNECTIONS, TOKEN_SCOPES, type ExpiryPreset, type TokenConnection, type TokenExpiry, type TokenLimits, type TokenScope } from "../../tokens-rules.js";
import { parseToken, parseTokenList, tokenErrorSlug, type ManagedToken, type TokenList } from "../../tokens.js";
import type { EditorAdapter, Loaded, Outcome, SubmitContext } from "../adapter.js";
import type { EditorTarget, ReviewModel, ReviewRow } from "../protocol.js";

export type ExpiryChoice = ExpiryPreset | "keep" | "custom";
export interface BearerDraft {
  name: string;
  scopes: TokenScope[];
  connections: TokenConnection[];
  expiry: ExpiryChoice;
  /** The picked date of a custom expiry, as the page read it in its own time zone. */
  customAt: number | null;
}

export interface BearerData extends TokenLimits {
  /** The token as saved (editing only). */
  current?: Pick<ManagedToken, "name" | "scopes" | "connections" | "expiresAtUnixMs">;
  /** Ids that existed when the form was read: tells a token this form created from older ones. */
  existing: string[];
  scopeOptions: { id: TokenScope; label: string; high: boolean; ask: boolean }[];
}

export interface BearerAdapterDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The list on the Control Center reads what was just written. */
  refresh(): Promise<unknown>;
  now(): number;
  watch?(listener: () => void): { dispose(): void };
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** A pasted token must never become a name: names are listed, logged and kept in drafts. */
const SECRET_LIKE = /cmcp_[0-9a-f]{16}_[0-9a-f]{8}/i;
const CHOICES: readonly ExpiryChoice[] = ["keep", ...EXPIRY_PRESETS, "custom"];
const KEYS = ["name", "scopes", "connections", "expiry", "customAt"];
const HOME = { route: "authentication", tab: "tokens" } as const;

const picked = <T extends string>(all: readonly T[], v: unknown): T[] | undefined =>
  Array.isArray(v) && new Set(v).size === v.length && v.every((x) => (all as readonly unknown[]).includes(x)) ? all.filter((a) => v.includes(a)) : undefined;

export function decodeBearerDraft(raw: unknown): BearerDraft | undefined {
  if (typeof raw !== "object" || raw === null || !Object.keys(raw).every((k) => KEYS.includes(k))) return undefined;
  const name: unknown = Reflect.get(raw, "name");
  const scopes = picked(TOKEN_SCOPES, Reflect.get(raw, "scopes"));
  const connections = picked(TOKEN_CONNECTIONS, Reflect.get(raw, "connections"));
  const expiry = CHOICES.find((c) => c === Reflect.get(raw, "expiry"));
  const customAt: unknown = Reflect.get(raw, "customAt");
  if (typeof name !== "string" || name.length > NAME_MAX * 4 || SECRET_LIKE.test(name) || !scopes || !connections || !expiry) return undefined;
  if (customAt !== null && !(typeof customAt === "number" && Number.isSafeInteger(customAt) && customAt > 0)) return undefined;
  return { name, scopes, connections, expiry, customAt };
}

/** Undefined keeps the current expiry. */
function expiryOf(draft: BearerDraft): TokenExpiry | undefined {
  if (draft.expiry === "keep") return undefined;
  return draft.expiry === "custom" ? { atUnixMs: draft.customAt ?? 0 } : { preset: draft.expiry };
}

function problems(draft: BearerDraft, data: BearerData, now: number): Record<string, string> {
  const errors: Record<string, string> = {};
  const name = draft.name.trim();
  if (name === "" || [...name].length > NAME_MAX || CONTROL.test(name)) errors["name"] = t("ui.tokens_flow.invalid_name", { max: NAME_MAX });
  if (draft.connections.length === 0) errors["connections"] = t("ui.tokens_flow.choose_a_connection");
  if (draft.scopes.length === 0) errors["scopes"] = t("ui.tokens_flow.choose_a_permission");
  if (!errors["connections"] && !errors["scopes"] && draft.connections.every((c) => effectiveScopes(draft.scopes, c, data).length === 0)) errors["rights"] = t("ui.tokens_flow.no_effective_scope");
  const expiry = expiryOf(draft);
  const at = expiry === undefined ? undefined : expiryAt(expiry, now);
  if (expiry === undefined ? !data.current : at === undefined || at <= now || at - now > MAX_LIFETIME_MS) errors["expiry"] = t("ui.tokens_flow.invalid_expiry");
  return errors;
}

const list = (words: string): string => (words === "" ? t("editor.bearer.none") : words);
const connectionWords = (connections: readonly TokenConnection[]): string => list(connections.map(connectionLabel).join(", "));
const effectiveWords = (scopes: readonly string[], connections: readonly TokenConnection[], rules: TokenLimits): string =>
  list(connections.map((c) => `${connectionLabel(c)}: ${list(scopeWords(effectiveScopes(scopes, c, rules)))}`).join("\n"));

/** Of these scopes, the ones the workspace asks about before each use. */
const asked = (data: BearerData, scopes: readonly string[]): TokenScope[] => data.scopeOptions.filter((o) => o.ask && scopes.includes(o.id)).map((o) => o.id);

/** The rights a confirmation is about: what each connection gets now, and what still needs approval. */
const impactOf = (data: BearerData, scopes: readonly string[], connections: readonly TokenConnection[]): unknown =>
  [connections.map((c) => [c, effectiveScopes(scopes, c, data)]), asked(data, scopes)];

/** The saved token next to what the draft would make of it. */
function rows(data: BearerData, draft: BearerDraft, now: number): ReviewRow[] {
  const { current } = data;
  const expiry = expiryOf(draft);
  const row = (label: string, was: string | undefined, proposed: string): ReviewRow => ({ label, current: was ?? "—", proposed, ...(was !== undefined && was !== proposed ? { changed: true } : {}) });
  return [
    row(t("editor.bearer.name"), current && plain(current.name, NAME_MAX), draft.name.trim()),
    row(t("editor.bearer.connections"), current && connectionWords(current.connections), connectionWords(draft.connections)),
    row(t("editor.bearer.permissions"), current && list(scopeWords(current.scopes)), list(scopeWords(draft.scopes))),
    row(t("editor.bearer.effective"), current && effectiveWords(current.scopes, current.connections, data), effectiveWords(draft.scopes, draft.connections, data)),
    row(t("editor.bearer.approval"), current && list(scopeWords(asked(data, current.scopes))), list(scopeWords(asked(data, draft.scopes)))),
    row(t("editor.bearer.expires"), current && localTime(current.expiresAtUnixMs), expiry === undefined ? localTime(current?.expiresAtUnixMs ?? now) : localTime(expiryAt(expiry, now))),
  ];
}

export function createBearerAdapter(d: BearerAdapterDeps): EditorAdapter<BearerDraft> {
  /** Creations whose outcome is not known yet, by name: the ids that existed before. Checked before another is made. */
  const unsettled = new Map<string, string[]>();

  const read = async (): Promise<TokenList> => {
    const tokens = parseTokenList(await d.gateway("tokens.list", {}));
    if (!tokens || tokens.storageError !== null) throw new Error(t("presentation.tokens.tokens_could_not_be_read"));
    return tokens;
  };

  const done = async (id: string): Promise<Outcome<BearerDraft>> => {
    await d.refresh().catch(() => undefined);
    return { type: "done", focus: { ...HOME, id } };
  };

  const consent = (draft: BearerDraft, data: BearerData): { impact: string; review: ReviewModel } => {
    const { current } = data;
    const impact = JSON.stringify([impactOf(data, draft.scopes, draft.connections), current ? impactOf(data, current.scopes, current.connections) : null]);
    if (!current) return { impact, review: { title: t("editor.bearer.review_create_title"), note: t("editor.bearer.review_create_note"), rows: rows(data, draft, d.now()), confirmLabel: t("editor.bearer.create") } };
    const expiry = expiryOf(draft);
    const more = expansionOf(current, { scopes: draft.scopes, connections: draft.connections, ...(expiry ? { expiry } : {}) }, d.now());
    const note = [
      ...(more && more.scopes.length > 0 ? [t("ui.tokens_flow.adds_permissions", { scopes: scopeWords(more.scopes) })] : []),
      ...(more && more.connections.length > 0 ? [t("ui.tokens_flow.adds_connections", { connections: connectionWords(more.connections) })] : []),
      ...(more?.laterExpiry !== undefined ? [t("ui.tokens_flow.expires_later", { date: localTime(more.laterExpiry) })] : []),
    ].join(" · ");
    return {
      impact,
      review: {
        title: t("ui.tokens_flow.expand_title", { name: plain(current.name, NAME_MAX) }),
        ...(note !== "" ? { note } : {}),
        rows: rows(data, draft, d.now()),
        warnings: [{ tone: "warn", title: t("ui.tokens_flow.expansion_applies_to_clients") }],
        confirmLabel: t("ui.tokens_flow.expand_button"),
      },
    };
  };

  /** A creation that was not confirmed: look before anything is made again. `undefined` means it did not happen. */
  const reconcile = async (name: string): Promise<Outcome<BearerDraft> | undefined> => {
    const before = unsettled.get(name) ?? [];
    let tokens: TokenList;
    try {
      tokens = await read();
    } catch {
      return { type: "errors", banner: { tone: "error", title: t("editor.bearer.outcome_unknown"), text: t("editor.bearer.outcome_unknown_detail") } };
    }
    unsettled.delete(name);
    const made = tokens.tokens.find((x) => x.name === name && !before.includes(x.id));
    if (!made) return undefined;
    await d.refresh().catch(() => undefined);
    return { type: "continue", target: { id: made.id }, banner: { tone: "warn", title: t("editor.bearer.secret_lost"), text: t("editor.bearer.secret_lost_detail") } };
  };

  const create = async (ctx: SubmitContext<BearerDraft>, data: BearerData): Promise<Outcome<BearerDraft>> => {
    const { draft } = ctx;
    const name = draft.name.trim();
    const expiry = expiryOf(draft);
    if (!ctx.confirmed) return { type: "review", review: consent(draft, data).review };
    if (unsettled.has(name)) {
      const earlier = await reconcile(name);
      if (earlier) return earlier;
    }
    let secret: string;
    let id: string;
    try {
      const answer = await d.gateway("tokens.create", { name, scopes: draft.scopes, connections: draft.connections, expiry });
      const value = answer["secret"];
      const made = parseToken(answer["token"]);
      if (typeof value !== "string" || value === "" || !made) throw new Error(t("ui.tokens_flow.unreadable_answer"));
      secret = value;
      id = made.id;
    } catch (e) {
      // A slug is the gateway's own refusal: nothing was written. Anything else may have been.
      if (tokenErrorSlug(e) !== "") return { type: "errors", banner: { tone: "error", title: tokenErrorText(e) } };
      unsettled.set(name, data.existing);
      return (await reconcile(name)) ?? { type: "errors", banner: { tone: "error", title: t("editor.bearer.not_created"), text: tokenErrorText(e) } };
    }
    await ctx.dialogs.reveal(t("editor.bearer.created_title", { name }), t("editor.bearer.shown_only_now"), [{ label: t("editor.bearer.secret_label"), text: secret }]);
    return done(id);
  };

  const update = async (ctx: SubmitContext<BearerDraft>, id: string, data: BearerData, current: NonNullable<BearerData["current"]>): Promise<Outcome<BearerDraft>> => {
    const { draft, confirmed } = ctx;
    const expiry = expiryOf(draft);
    const next = { name: draft.name.trim(), scopes: draft.scopes, connections: draft.connections, ...(expiry ? { expiry } : {}) };
    const review = (): Outcome<BearerDraft> => ({ type: "review", review: consent(draft, data).review });
    if (!confirmed && expansionOf(current, next, d.now())) return review();
    try {
      await d.gateway("tokens.update", { id, ...next, ...(confirmed ? { confirmExpansion: true } : {}) });
    } catch (e) {
      // The gateway saw growth this editor did not (its record changed since it was read): ask.
      if (tokenErrorSlug(e) === "confirmation_required" && !confirmed) return review();
      if (tokenErrorSlug(e) === "") throw e;
      return { type: "errors", banner: { tone: "error", title: tokenErrorText(e) } };
    }
    return done(id);
  };

  return {
    kind: "bearer",
    home: HOME,
    identity: (target: EditorTarget) => target.id ?? "new",

    async load(target) {
      const tokens = await read();
      const token = target.id === undefined ? undefined : tokens.tokens.find((x) => x.id === target.id);
      if (target.id !== undefined && !token) return { gone: t("ui.tokens_flow.unknown_token") };
      if (token?.status === "revoked") return { gone: t("ui.tokens_flow.revoked") };
      const data: BearerData = {
        ...(token ? { current: { name: token.name, scopes: token.scopes, connections: token.connections, expiresAtUnixMs: token.expiresAtUnixMs } } : {}),
        existing: tokens.tokens.map((x) => x.id),
        scopeOptions: TOKEN_SCOPES.map((id) => ({ id, label: scopeInfo(id).word, high: scopeInfo(id).high, ask: tokens.workspace.ask.includes(id) })),
        limits: tokens.limits,
        denied: tokens.workspace.denied,
      };
      return {
        draft: token
          ? { name: plain(token.name, NAME_MAX), scopes: token.scopes, connections: token.connections, expiry: "keep", customAt: null }
          : { name: "", scopes: ["read"], connections: ["local"], expiry: "24h", customAt: null },
        // Only what a save would overwrite: use and status moving on is no conflict.
        revision: token ? JSON.stringify([token.name, token.scopes, token.connections, token.expiresAtUnixMs]) : "new",
        data,
        title: token ? t("editor.bearer.edit_title", { name: plain(token.name, NAME_MAX) }) : t("editor.bearer.create_title"),
        crumb: t("editor.bearer.crumb"),
      };
    },

    decode: decodeBearerDraft,

    consent: (draft, loaded) => consent(draft, loaded.data as BearerData),

    describe(draft, loaded) {
      const data = loaded.data as BearerData;
      const errors = problems(draft, data, d.now());
      return {
        primary: data.current ? t("editor.bearer.save") : t("editor.bearer.review"),
        disabled: Object.keys(errors).length > 0,
        errors,
        ...(data.current ? {} : { footnote: t("editor.bearer.not_created_yet") }),
      };
    },

    async submit(ctx) {
      const data = ctx.loaded.data as BearerData;
      const errors = problems(ctx.draft, data, d.now());
      if (Object.keys(errors).length > 0) return { type: "errors", errors };
      return ctx.target.id !== undefined && data.current ? update(ctx, ctx.target.id, data, data.current) : create(ctx, data);
    },

    compare: (current: Loaded<BearerDraft>, mine) => rows(current.data as BearerData, mine, d.now()),

    ...(d.watch ? { watch: d.watch.bind(d) } : {}),
  };
}
