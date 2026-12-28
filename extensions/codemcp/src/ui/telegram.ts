// The Telegram contract with the gateway as the editor sees it: types, strict parsers for every `telegram.*` answer, and a thin
// typed client. Free of `vscode`. Everything that arrives is untrusted JSON until a parser here accepted it: wrong types,
// unknown enum values, oversized strings and malformed ids are rejected, never coerced. Telegram user and chat ids are decimal
// STRINGS everywhere (never JS numbers). No bot token is ever part of what is parsed, shown or logged: the token travels only
// out of the editor in `telegram.setCredential`, and every error text that could echo it is scrubbed first.
import { ProtocolError, sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../i18n.js";
import { visible } from "./approval-detail.js";

export const TELEGRAM_STATES = ["disabled", "needs_token", "starting", "connected", "reconnecting", "auth_failed", "conflict", "unavailable"] as const;
export type TelegramState = (typeof TELEGRAM_STATES)[number];
export const POLLING_ERRORS = ["unauthorized", "forbidden", "conflict", "rate_limited", "network", "server", "bad_request", "invalid_config", "webhook_active", "bot_changed", "storage", "handler_retry"] as const;
/** `unknown` stands for a code this editor has no words for, as a newer gateway may send. */
export type PollingError = (typeof POLLING_ERRORS)[number] | "unknown";
export const STORAGE_REASONS = ["corrupt", "newer_version", "unsafe_path", "io", "database"] as const;
/** Why the gateway could not open Telegram's private storage. */
export type StorageReason = (typeof STORAGE_REASONS)[number];
export const ROLES = ["owner", "operator", "viewer"] as const;
export type Role = (typeof ROLES)[number];
export const isRole = (v: unknown): v is Role => typeof v === "string" && (ROLES as readonly string[]).includes(v);
export const REQUEST_STATES = ["pending", "approved", "denied", "invalidated", "expired"] as const;
export type RequestState = (typeof REQUEST_STATES)[number];
export const FEATURE_GROUPS = ["basic", "monitoring", "remote", "future"] as const;
export type FeatureGroup = (typeof FEATURE_GROUPS)[number];
export const RISKS = ["safe", "sensitive", "effectful"] as const;
export type Risk = (typeof RISKS)[number];
export const LEVELS = ["minimal", "standard", "detailed"] as const;
export type NotifyLevel = (typeof LEVELS)[number];
export const isLevel = (v: unknown): v is NotifyLevel => typeof v === "string" && (LEVELS as readonly string[]).includes(v);
export const MODES = ["immediate", "batched", "muted"] as const;
export type NotifyMode = (typeof MODES)[number];
export const isMode = (v: unknown): v is NotifyMode => typeof v === "string" && (MODES as readonly string[]).includes(v);

export const BOT_LANGUAGES = ["en", "vi"] as const;
export type BotLanguage = (typeof BOT_LANGUAGES)[number];
export const isBotLanguage = (v: unknown): v is BotLanguage => typeof v === "string" && (BOT_LANGUAGES as readonly string[]).includes(v);

export interface BotView { id: string; username: string; name: string }
export interface TelegramStatus {
  revision: number;
  enabled: boolean;
  pairingAllowed: boolean;
  /** Language of the bot's own messages; absent until the first initialisation from the editor's language. */
  language?: BotLanguage;
  state: TelegramState;
  hasCredential: boolean;
  bot: BotView | null;
  polling: { lastSuccessAtMs?: number; lastErrorCode?: PollingError; retryAtMs?: number };
  counts: { accounts: number; pending: number };
  queue: { depth: number; sent: number; failed: number; unknown: number };
  storage: "ok" | "unavailable";
  storageReason?: StorageReason;
  webhookActive: boolean;
  reviewWindow?: string;
}
export interface TelegramTest { ok: boolean; bot?: BotView; webhookActive: boolean; reason?: string }
export interface Identity { userId: string; chatId: string; username?: string; firstName: string; lastName?: string; languageCode?: string }
export interface PairingRequest { requestId: string; sessionId: string; identity: Identity; state: RequestState; createdAtMs: number; expiresAtMs: number }
/** The live pairing code. Never kept in the shared store: it is fetched only while the Pairing page is visible. */
export interface PairingView { sessionId: string; code: string; link: string; qrSvg: string; createdAtMs: number; expiresAtMs: number; pending: number }
export interface ReviewGrant { request: PairingRequest; decisionToken: string }
export interface AccountView {
  userId: string; chatId: string; username?: string; firstName: string; lastName?: string; languageCode?: string;
  role: Role; status: "paired" | "disabled"; pairedAtMs: number; lastSeenAtMs?: number;
  capabilities: Record<string, boolean>; overrides: Record<string, boolean>;
}
export interface DecisionResult { request: PairingRequest; account?: AccountView }
export interface FeatureView { id: string; group: FeatureGroup; command?: string; risk: Risk; supported: boolean; unsupportedReason?: string; enabled: boolean }
export interface FeaturesView { features: FeatureView[]; roles: Record<Role, string[]> }
export interface NotifyCatalogEntry { id: string; supported: boolean; unsupportedReason?: string; security: boolean }
export interface NotifyPrefs { events: Record<string, boolean>; level: NotifyLevel; mode: NotifyMode; quietHours: { enabled: boolean; startMin: number; endMin: number } | null }
export interface NotificationsView { enabled: boolean; catalog: NotifyCatalogEntry[]; accounts: { userId: string; prefs: NotifyPrefs }[] }
export interface ActivityEntry { id: string; atMs: number; type: string; result: string; userId?: string; summary: string }
export interface ActivityPage { entries: ActivityEntry[]; nextBefore?: number }

/** The one help link the page may open, and the shape of the pairing link the gateway builds; nothing else is ever opened from a Telegram page. */
export const BOTFATHER_URL = "https://t.me/BotFather";
const PAIRING_LINK = /^https:\/\/t\.me\/[A-Za-z0-9_]{3,64}\?start=[A-Za-z0-9_-]{1,64}$/;
export const isAllowedExternal = (url: string): boolean => url === BOTFATHER_URL || PAIRING_LINK.test(url);

/** Ids on the wire. User ids are positive, chat ids may be negative in Telegram generally (private chats are positive). */
export const USER_ID = /^[1-9][0-9]{0,18}$/;
export const CHAT_ID = /^-?[1-9][0-9]{0,18}$/;
/** A capability or event id from the gateway registry: dotted lower-case words. A button may name only ids the gateway listed. */
export const CAPABILITY_ID = /^(?=.{3,56}$)[a-z][a-z0-9_]{0,31}(?:\.[a-z0-9_]{1,32}){1,3}$/;
const OPAQUE = /^[A-Za-z0-9._~:+/=-]{1,128}$/;
const TOKEN = /^[A-Za-z0-9._~:+/=-]{1,256}$/;
const CODE = /^[A-Za-z0-9_-]{22,64}$/;
const BOT_USERNAME = /^[A-Za-z0-9_]{3,64}$/;
const LANG = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,2}$/;
export const MAX_ACCOUNTS = 100;
export const MAX_PENDING = 50;
export const ACTIVITY_PAGE = 25;

class Bad extends Error {}
const bad = (what: string): never => { throw new Bad(what); };

function record(v: unknown, what: string): object {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return bad(what);
  return v;
}
const field = (o: object, k: string): unknown => Reflect.get(o, k);
function str(v: unknown, max: number, what: string): string {
  if (typeof v !== "string" || v.length > max) return bad(what);
  return v;
}
function optStr(v: unknown, max: number, what: string): string | undefined {
  return v === undefined || v === null ? undefined : str(v, max, what);
}
function bool(v: unknown, what: string): boolean {
  if (typeof v !== "boolean") return bad(what);
  return v;
}
function count(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) return bad(what);
  return v;
}
function optCount(v: unknown, what: string): number | undefined {
  return v === undefined || v === null ? undefined : count(v, what);
}
function list<T>(v: unknown, max: number, what: string, each: (x: unknown) => T): T[] {
  if (!Array.isArray(v) || v.length > max) return bad(what);
  return v.map(each);
}
function oneOf<T extends string>(v: unknown, set: readonly T[], what: string): T {
  const found = set.find((s) => s === v);
  if (found === undefined) return bad(what);
  return found;
}
function matching(v: unknown, re: RegExp, what: string): string {
  if (typeof v !== "string" || !re.test(v)) return bad(what);
  return v;
}
function boolMap(v: unknown, max: number, what: string): Record<string, boolean> {
  const o = record(v, what);
  const keys = Object.keys(o);
  if (keys.length > max) return bad(what);
  const out: Record<string, boolean> = Object.create(null) as Record<string, boolean>;
  for (const k of keys) { if (!CAPABILITY_ID.test(k)) return bad(what); out[k] = bool(field(o, k), what); }
  return out;
}
const botOf = (v: unknown, what: string): BotView => {
  const o = record(v, what);
  return { id: matching(field(o, "id"), USER_ID, `${what}.id`), username: matching(field(o, "username"), BOT_USERNAME, `${what}.username`), name: str(field(o, "name"), 128, `${what}.name`) };
};

const pollingErrorOf = (v: unknown): PollingError => {
  const code = str(v, 64, "lastErrorCode");
  return POLLING_ERRORS.find((c) => c === code) ?? "unknown";
};

/** Runs a parser; a rejected shape becomes `undefined`, any other failure is a bug and propagates. */
function parseOr<T>(raw: unknown, f: (raw: unknown) => T): T | undefined {
  try { return f(raw); } catch (e) { if (e instanceof Bad) return undefined; throw e; }
}

// ------------------------------------------------------------------------------------------------ status

export function parseStatus(raw: unknown): TelegramStatus | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "status");
    const pollRaw = record(field(o, "polling"), "polling");
    const countsRaw = record(field(o, "counts"), "counts");
    const queueRaw = record(field(o, "queue"), "queue");
    const botRaw = field(o, "bot");
    const lastError = field(pollRaw, "lastErrorCode");
    const lastSuccess = optCount(field(pollRaw, "lastSuccessAtMs"), "lastSuccessAtMs");
    const retry = optCount(field(pollRaw, "retryAtMs"), "retryAtMs");
    const review = optStr(field(o, "reviewWindow"), 128, "reviewWindow");
    const status: TelegramStatus = {
      revision: count(field(o, "revision"), "revision"),
      enabled: bool(field(o, "enabled"), "enabled"),
      pairingAllowed: bool(field(o, "pairingAllowed"), "pairingAllowed"),
      state: oneOf(field(o, "state"), TELEGRAM_STATES, "state"),
      hasCredential: bool(field(o, "hasCredential"), "hasCredential"),
      bot: botRaw === null || botRaw === undefined ? null : botOf(botRaw, "bot"),
      polling: {
        ...(lastSuccess !== undefined ? { lastSuccessAtMs: lastSuccess } : {}),
        ...(lastError !== undefined && lastError !== null ? { lastErrorCode: pollingErrorOf(lastError) } : {}),
        ...(retry !== undefined ? { retryAtMs: retry } : {}),
      },
      counts: { accounts: count(field(countsRaw, "accounts"), "counts.accounts"), pending: count(field(countsRaw, "pending"), "counts.pending") },
      queue: { depth: count(field(queueRaw, "depth"), "queue.depth"), sent: count(field(queueRaw, "sent"), "queue.sent"), failed: count(field(queueRaw, "failed"), "queue.failed"), unknown: count(field(queueRaw, "unknown"), "queue.unknown") },
      storage: oneOf(field(o, "storage"), ["ok", "unavailable"] as const, "storage"),
      webhookActive: bool(field(o, "webhookActive"), "webhookActive"),
    };
    if (review !== undefined && review !== "") status.reviewWindow = matching(review, OPAQUE, "reviewWindow");
    const storageReason = STORAGE_REASONS.find((s) => s === field(o, "storageReason"));
    if (storageReason !== undefined) status.storageReason = storageReason;
    const language = field(o, "language");
    if (language !== undefined && language !== null) status.language = oneOf(language, BOT_LANGUAGES, "language");
    return status;
  });
}

export function parseTest(raw: unknown): TelegramTest | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "test");
    const bot = field(o, "bot");
    const reason = optStr(field(o, "reason"), 300, "reason");
    return { ok: bool(field(o, "ok"), "ok"), ...(bot !== undefined && bot !== null ? { bot: botOf(bot, "bot") } : {}), webhookActive: bool(field(o, "webhookActive"), "webhookActive"), ...(reason !== undefined ? { reason } : {}) };
  });
}

// ------------------------------------------------------------------------------------------------ pairing

function identityOf(raw: unknown): Identity {
  const o = record(raw, "identity");
  const username = optStr(field(o, "username"), 64, "username");
  const last = optStr(field(o, "lastName"), 128, "lastName");
  const lang = optStr(field(o, "languageCode"), 16, "languageCode");
  const id: Identity = {
    userId: matching(field(o, "userId"), USER_ID, "userId"),
    chatId: matching(field(o, "chatId"), CHAT_ID, "chatId"),
    firstName: str(field(o, "firstName"), 128, "firstName"),
  };
  if (username !== undefined && username !== "") id.username = username;
  if (last !== undefined && last !== "") id.lastName = last;
  // Telegram passes on whatever the person's app reports: an odd code is left out and the account stays usable.
  if (lang !== undefined && LANG.test(lang)) id.languageCode = lang;
  return id;
}

function requestOf(raw: unknown): PairingRequest {
  const o = record(raw, "request");
  return {
    requestId: matching(field(o, "requestId"), OPAQUE, "requestId"),
    sessionId: matching(field(o, "sessionId"), OPAQUE, "sessionId"),
    identity: identityOf(field(o, "identity")),
    state: oneOf(field(o, "state"), REQUEST_STATES, "state"),
    createdAtMs: count(field(o, "createdAtMs"), "createdAtMs"),
    expiresAtMs: count(field(o, "expiresAtMs"), "expiresAtMs"),
  };
}

export const parsePairingRequest = (raw: unknown): PairingRequest | undefined => parseOr(raw, requestOf);

export function parsePending(raw: unknown): PairingRequest[] | undefined {
  return parseOr(raw, (r) => list(field(record(r, "pending"), "requests"), MAX_PENDING, "requests", requestOf));
}

const SVG_TAGS = new Set(["svg", "rect", "path", "g"]);
const SVG_ATTRS: Record<string, RegExp> = {
  xmlns: /^http:\/\/www\.w3\.org\/2000\/svg$/,
  version: /^1\.[01]$/,
  width: /^[0-9.]{1,12}(?:px)?$/,
  height: /^[0-9.]{1,12}(?:px)?$/,
  viewBox: /^[0-9. -]{1,64}$/,
  x: /^-?[0-9.]{1,12}$/,
  y: /^-?[0-9.]{1,12}$/,
  d: /^[MmLlHhVvZz0-9.,\s-]{1,200000}$/,
  fill: /^(?:#[0-9a-fA-F]{3,8}|none|black|white)$/,
  stroke: /^(?:#[0-9a-fA-F]{3,8}|none|black|white)$/,
  "shape-rendering": /^(?:crispEdges|auto|optimizeSpeed|geometricPrecision)$/,
  transform: /^(?:translate|scale)\([0-9., -]{1,40}\)$/,
};
export const MAX_QR_BYTES = 200 * 1024;

/**
 * Whether `svg` is the plain picture of a QR code and nothing else: only svg/rect/path/g elements, only layout attributes with
 * numeric or colour values, no script, style, link, foreignObject, event attribute, entity or comment. It is the only text this
 * editor ever puts in front of a page as an image, so it is checked field by field rather than trusted.
 */
export function isPlainQrSvg(svg: string): boolean {
  if (svg.length === 0 || svg.length > MAX_QR_BYTES) return false;
  const body = svg.replace(/^<\?xml[^<>]*\?>\s*/, "").replace(/^<!DOCTYPE[^<>]*>\s*/i, "");
  if (/<!|&|<\?/.test(body)) return false;
  let depth = 0;
  let sawRoot = false;
  let pos = 0;
  const tag = /<(\/?)([A-Za-z][A-Za-z0-9]*)((?:\s+[A-Za-z:-]+="[^"<>&]*")*)\s*(\/?)>/y;
  while (pos < body.length) {
    if (body[pos] !== "<") { if (!/\s/.test(body[pos] ?? "")) return false; pos += 1; continue; }
    tag.lastIndex = pos;
    const m = tag.exec(body);
    if (!m) return false;
    const [whole, close, name = "", attrs = "", selfClose] = m;
    if (!SVG_TAGS.has(name)) return false;
    if (close === "/") { if (attrs.trim() !== "" || selfClose === "/") return false; depth -= 1; if (depth < 0) return false; }
    else {
      if (!sawRoot) { if (name !== "svg") return false; sawRoot = true; }
      else if (depth === 0) return false; // one root only
      for (const a of attrs.matchAll(/\s+([A-Za-z:-]+)="([^"]*)"/g)) {
        const re = SVG_ATTRS[a[1] ?? ""];
        if (!re || !re.test(a[2] ?? "")) return false;
      }
      if (selfClose !== "/") depth += 1;
    }
    pos += whole.length;
  }
  return sawRoot && depth === 0;
}

export function parsePairingView(raw: unknown): PairingView | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "pairing");
    const code = matching(field(o, "code"), CODE, "code");
    const link = str(field(o, "link"), 200, "link");
    const m = /^https:\/\/t\.me\/([A-Za-z0-9_]{3,64})\?start=([A-Za-z0-9_-]{1,64})$/.exec(link);
    if (!m || m[2] !== code) return bad("link");
    const qrSvg = str(field(o, "qrSvg"), MAX_QR_BYTES, "qrSvg");
    if (!isPlainQrSvg(qrSvg)) return bad("qrSvg");
    return { sessionId: matching(field(o, "sessionId"), OPAQUE, "sessionId"), code, link, qrSvg, createdAtMs: count(field(o, "createdAtMs"), "createdAtMs"), expiresAtMs: count(field(o, "expiresAtMs"), "expiresAtMs"), pending: count(field(o, "pending"), "pending") };
  });
}

export function parseReview(raw: unknown): ReviewGrant | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "review");
    return { request: requestOf(field(o, "request")), decisionToken: matching(field(o, "decisionToken"), TOKEN, "decisionToken") };
  });
}

function accountOf(raw: unknown): AccountView {
  const o = record(raw, "account");
  const id = identityOf(o);
  const seen = optCount(field(o, "lastSeenAtMs"), "lastSeenAtMs");
  return {
    ...id,
    role: oneOf(field(o, "role"), ROLES, "role"),
    status: oneOf(field(o, "status"), ["paired", "disabled"] as const, "status"),
    pairedAtMs: count(field(o, "pairedAtMs"), "pairedAtMs"),
    ...(seen !== undefined ? { lastSeenAtMs: seen } : {}),
    capabilities: boolMap(field(o, "capabilities"), 64, "capabilities"),
    overrides: boolMap(field(o, "overrides"), 64, "overrides"),
  };
}

export const parseAccount = (raw: unknown): AccountView | undefined => parseOr(raw, accountOf);

export function parseAccounts(raw: unknown): AccountView[] | undefined {
  return parseOr(raw, (r) => list(field(record(r, "accounts"), "accounts"), MAX_ACCOUNTS, "accounts", accountOf));
}

export function parseDecision(raw: unknown): DecisionResult | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "decision");
    const acc = field(o, "account");
    return { request: requestOf(field(o, "request")), ...(acc !== undefined && acc !== null ? { account: accountOf(acc) } : {}) };
  });
}

// ------------------------------------------------------------------------------------------------ features and notifications

function featureOf(raw: unknown): FeatureView {
  const o = record(raw, "feature");
  const command = optStr(field(o, "command"), 64, "command");
  const why = optStr(field(o, "unsupportedReason"), 300, "unsupportedReason");
  return {
    id: matching(field(o, "id"), CAPABILITY_ID, "id"),
    group: oneOf(field(o, "group"), FEATURE_GROUPS, "group"),
    ...(command !== undefined && command !== "" ? { command } : {}),
    risk: oneOf(field(o, "risk"), RISKS, "risk"),
    supported: bool(field(o, "supported"), "supported"),
    ...(why !== undefined && why !== "" ? { unsupportedReason: why } : {}),
    enabled: bool(field(o, "enabled"), "enabled"),
  };
}

export function parseFeatures(raw: unknown): FeaturesView | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "features");
    const features = list(field(o, "features"), 64, "features", featureOf);
    const rolesRaw = field(o, "roles");
    const roles: Record<Role, string[]> = { owner: [], operator: [], viewer: [] };
    if (rolesRaw !== undefined && rolesRaw !== null) {
      const ro = record(rolesRaw, "roles");
      for (const role of ROLES) roles[role] = list(field(ro, role), 64, "roles", (x) => matching(x, CAPABILITY_ID, "roles"));
    }
    return { features, roles };
  });
}

function prefsOf(raw: unknown): NotifyPrefs {
  const o = record(raw, "prefs");
  const q = field(o, "quietHours");
  let quiet: NotifyPrefs["quietHours"] = null;
  if (q !== undefined && q !== null) {
    const qo = record(q, "quietHours");
    const minute = (v: unknown, w: string): number => { const n = count(v, w); return n < 1440 ? n : bad(w); };
    quiet = { enabled: bool(field(qo, "enabled"), "quiet.enabled"), startMin: minute(field(qo, "startMin"), "quiet.startMin"), endMin: minute(field(qo, "endMin"), "quiet.endMin") };
  }
  return { events: boolMap(field(o, "events"), 32, "events"), level: oneOf(field(o, "level"), LEVELS, "level"), mode: oneOf(field(o, "mode"), MODES, "mode"), quietHours: quiet };
}

export function parseNotifications(raw: unknown): NotificationsView | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "notifications");
    return {
      enabled: bool(field(o, "enabled"), "enabled"),
      catalog: list(field(o, "catalog"), 32, "catalog", (c): NotifyCatalogEntry => {
        const x = record(c, "catalog");
        const why = optStr(field(x, "unsupportedReason"), 300, "unsupportedReason");
        return { id: matching(field(x, "id"), CAPABILITY_ID, "id"), supported: bool(field(x, "supported"), "supported"), ...(why !== undefined && why !== "" ? { unsupportedReason: why } : {}), security: bool(field(x, "security"), "security") };
      }),
      accounts: list(field(o, "accounts"), MAX_ACCOUNTS, "accounts", (a) => { const x = record(a, "account"); return { userId: matching(field(x, "userId"), USER_ID, "userId"), prefs: prefsOf(field(x, "prefs")) }; }),
    };
  });
}

export function parseActivity(raw: unknown): ActivityPage | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "activity");
    const next = optCount(field(o, "nextBefore"), "nextBefore");
    return {
      entries: list(field(o, "entries"), 200, "entries", (e): ActivityEntry => {
        const x = record(e, "entry");
        const user = optStr(field(x, "userId"), 20, "userId");
        return {
          // The gateway numbers rows (a SQLite row id); an opaque string id is accepted too.
          id: typeof field(x, "id") === "number" ? String(count(field(x, "id"), "id")) : matching(field(x, "id"), OPAQUE, "id"),
          atMs: count(field(x, "atMs"), "atMs"),
          type: str(field(x, "type"), 64, "type"),
          result: str(field(x, "result"), 64, "result"),
          ...(user !== undefined && user !== "" ? { userId: matching(user, USER_ID, "userId") } : {}),
          summary: str(field(x, "summary"), 400, "summary"),
        };
      }),
      ...(next !== undefined ? { nextBefore: next } : {}),
    };
  });
}

// ------------------------------------------------------------------------------------------------ safe errors

/** Removes anything shaped like a bot token (`<digits>:<secret>`), and a token given explicitly, from text that may be shown or logged. */
export function scrubToken(text: string, token?: string): string {
  let out = text;
  if (token !== undefined && token.length >= 8) out = out.split(token).join("<token>");
  return out.replace(/(?<![0-9])[0-9]{3,16}:[A-Za-z0-9_-]{8,}/g, "<token>");
}

/** What a failed Telegram request says: a stable sentence for the cases a person can act on, otherwise the sanitized gateway text. Never a token. */
export function telegramError(e: unknown, token?: string): string {
  if (e instanceof ProtocolError) {
    switch (e.code) {
      case "Conflict": return t("ui.telegram.that_changed_meanwhile_the_request_is");
      case "NotActive": return t("ui.telegram.telegram_is_not_running_right_now");
      case "UnsupportedCapability": return t("ui.telegram.the_gateway_does_not_support_that");
      case "ApprovalDenied": return t("ui.telegram.the_gateway_refused_that");
      default: break;
    }
  }
  return scrubToken(sanitizeDiagnostic(e instanceof Error ? e.message : t("common.request_failed")), token);
}

/** A malformed answer from the gateway; the message names the method, never the payload. */
export class TelegramContractError extends ProtocolError {
  constructor(method: string) { super("InvalidRequest", `the gateway sent a ${method} answer this editor could not read`); }
}

// ------------------------------------------------------------------------------------------------ client

export type GatewayRequest = (method: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>;

const must = <T>(method: string, v: T | undefined): T => { if (v === undefined) throw new TelegramContractError(method); return v; };

/** Typed wrappers for every window-only `telegram.*` method. Each answer is validated; a method name is never taken from outside. */
export class TelegramClient {
  constructor(private readonly request: GatewayRequest) {}

  async status(): Promise<TelegramStatus> { return must("telegram.status", parseStatus(await this.request("telegram.status", {}))); }
  /**
   * Sends the bot token to the gateway (memory only there). The token is in no returned value and no error text. The token the
   * gateway already runs with changes nothing, unless `restart` asks for a fresh connection.
   */
  async setCredential(token: string, restart = false): Promise<TelegramStatus> {
    try { return must("telegram.setCredential", parseStatus(await this.request("telegram.setCredential", { token, ...(restart ? { restart } : {}) }))); }
    catch (e) { throw scrubbed(e, token); }
  }
  async clearCredential(): Promise<TelegramStatus> { return must("telegram.clearCredential", parseStatus(await this.request("telegram.clearCredential", {}))); }
  /** `language` is the person's choice; `languageDefault` (an editor language tag) only fills a language that was never set. */
  async configure(patch: { enabled?: boolean; pairingAllowed?: boolean; language?: BotLanguage; languageDefault?: string }): Promise<TelegramStatus> {
    return must("telegram.configure", parseStatus(await this.request("telegram.configure", {
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.pairingAllowed !== undefined ? { pairingAllowed: patch.pairingAllowed } : {}),
      ...(patch.language !== undefined ? { language: patch.language } : {}),
      ...(patch.languageDefault !== undefined ? { languageDefault: patch.languageDefault } : {}),
    })));
  }
  async test(): Promise<TelegramTest> { return must("telegram.test", parseTest(await this.request("telegram.test", {}))); }
  async deleteWebhook(): Promise<TelegramStatus> { return must("telegram.webhook.delete", parseStatus(await this.request("telegram.webhook.delete", {}))); }

  async pairingCreate(): Promise<PairingView> { return must("telegram.pairing.create", parsePairingView(await this.request("telegram.pairing.create", {}))); }
  async pairingRegenerate(): Promise<PairingView> { return must("telegram.pairing.regenerate", parsePairingView(await this.request("telegram.pairing.regenerate", {}))); }
  async pairingCurrent(): Promise<PairingView | null> {
    const r = await this.request("telegram.pairing.current", {});
    const live: unknown = Reflect.get(r, "pairing");
    if (live === null) return null;
    return must("telegram.pairing.current", parsePairingView(live));
  }
  async pairingCancel(): Promise<void> { await this.request("telegram.pairing.cancel", {}); }
  async pairingPending(): Promise<PairingRequest[]> { return must("telegram.pairing.pending", parsePending(await this.request("telegram.pairing.pending", {}))); }
  async pairingReview(requestId: string): Promise<ReviewGrant> {
    if (!OPAQUE.test(requestId)) throw new ProtocolError("InvalidRequest", "that is not a request id");
    return must("telegram.pairing.review", parseReview(await this.request("telegram.pairing.review", { requestId })));
  }
  async pairingDecide(requestId: string, decisionToken: string, approve: boolean): Promise<DecisionResult> {
    if (!OPAQUE.test(requestId) || !TOKEN.test(decisionToken)) throw new ProtocolError("InvalidRequest", "that is not a decision");
    try { return must("telegram.pairing.decide", parseDecision(await this.request("telegram.pairing.decide", { requestId, decisionToken, approve }))); }
    catch (e) { throw scrubbed(e, decisionToken); }
  }

  async accountsList(): Promise<AccountView[]> { return must("telegram.accounts.list", parseAccounts(await this.request("telegram.accounts.list", {}))); }
  async accountsUpdate(userId: string, patch: { role?: Role; overrides?: Record<string, boolean | null> }): Promise<AccountView> {
    if (!USER_ID.test(userId)) throw new ProtocolError("InvalidRequest", "that is not a Telegram user id");
    return must("telegram.accounts.update", parseAccount(await this.request("telegram.accounts.update", { userId, ...(patch.role !== undefined ? { role: patch.role } : {}), ...(patch.overrides !== undefined ? { overrides: patch.overrides } : {}) })));
  }
  async accountsDisable(userId: string, disabled: boolean): Promise<AccountView> {
    if (!USER_ID.test(userId)) throw new ProtocolError("InvalidRequest", "that is not a Telegram user id");
    return must("telegram.accounts.disable", parseAccount(await this.request("telegram.accounts.disable", { userId, disabled })));
  }
  async accountsRevoke(userId: string): Promise<void> {
    if (!USER_ID.test(userId)) throw new ProtocolError("InvalidRequest", "that is not a Telegram user id");
    await this.request("telegram.accounts.revoke", { userId });
  }

  async featuresGet(): Promise<FeaturesView> { return must("telegram.features.get", parseFeatures(await this.request("telegram.features.get", {}))); }
  async featuresSet(id: string, enabled: boolean, confirm = false): Promise<FeaturesView> {
    if (!CAPABILITY_ID.test(id)) throw new ProtocolError("InvalidRequest", "that is not a feature id");
    return must("telegram.features.set", parseFeatures(await this.request("telegram.features.set", { id, enabled, ...(confirm ? { confirm: true } : {}) })));
  }
  async notificationsGet(): Promise<NotificationsView> { return must("telegram.notifications.get", parseNotifications(await this.request("telegram.notifications.get", {}))); }
  async notificationsSet(patch: { enabled?: boolean; userId?: string; events?: Record<string, boolean>; level?: NotifyLevel; mode?: NotifyMode; quietHours?: NotifyPrefs["quietHours"] }): Promise<NotificationsView> {
    if (patch.userId !== undefined && !USER_ID.test(patch.userId)) throw new ProtocolError("InvalidRequest", "that is not a Telegram user id");
    return must("telegram.notifications.set", parseNotifications(await this.request("telegram.notifications.set", { ...patch })));
  }
  async activityList(opts: { limit?: number; before?: number } = {}): Promise<ActivityPage> {
    return must("telegram.activity.list", parseActivity(await this.request("telegram.activity.list", { limit: opts.limit ?? ACTIVITY_PAGE, ...(opts.before !== undefined ? { before: opts.before } : {}) })));
  }
  async commandsSync(): Promise<boolean> {
    const r = await this.request("telegram.commands.sync", {});
    return Reflect.get(r, "ok") === true;
  }
}

function scrubbed(e: unknown, secret: string): unknown {
  if (e instanceof ProtocolError) return new ProtocolError(e.code, scrubToken(e.message, secret));
  if (e instanceof Error) return new Error(scrubToken(e.message, secret));
  return e;
}

/**
 * Quiet hours are minutes of the UTC day in the gateway. `offsetMin` is `Date.getTimezoneOffset()` (UTC minus local, in minutes at that
 * moment), so these convert the owner's local clock to and from what the gateway stores. A daylight-saving change shifts the local time by an hour.
 */
export const utcToLocalMin = (utc: number, offsetMin: number): number => (((utc - offsetMin) % 1440) + 1440) % 1440;
export const localToUtcMin = (local: number, offsetMin: number): number => (((local + offsetMin) % 1440) + 1440) % 1440;
export const clockText = (min: number): string => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

/** The `telegram.changed` event the gateway pushes: counts and the window that should review. Carries no code, token or chat text. */
export interface TelegramChanged { revision: number; pending: number; reviewWindow: string | null }

export function parseChanged(raw: unknown): TelegramChanged | undefined {
  return parseOr(raw, (r) => {
    const o = record(r, "changed");
    const rw = field(o, "reviewWindow");
    return { revision: count(field(o, "revision"), "revision"), pending: count(field(o, "pending"), "pending"), reviewWindow: rw === undefined || rw === null ? null : matching(rw, OPAQUE, "reviewWindow") };
  });
}

/** Display text from outside: whitespace flattened, control and bidirectional characters shown as escapes, bounded. */
export function shownText(s: string, max = 200): string {
  const flat = visible(s.replace(/\s+/g, " ").trim());
  return flat.length > max ? `${[...flat].slice(0, max - 1).join("")}…` : flat;
}

/** How a Telegram person is named on screen: display name and, when set, @username. Neither is an identity; the numeric id is. */
export function displayName(i: { firstName: string; lastName?: string; username?: string }): string {
  const name = shownText([i.firstName, i.lastName ?? ""].join(" "), 120);
  const user = i.username !== undefined ? ` (@${shownText(i.username, 40)})` : "";
  return `${name === "" ? t("ui.telegram_review.no_name") : name}${user}`;
}
