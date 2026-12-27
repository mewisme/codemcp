// A connector client (for a connector that cannot register itself): a name and its redirect URIs, created by one `oauth.clientCreate`
// call. The secret exists only in the gateway's answer and is revealed once. There is no edit: the gateway only creates and deletes.
import { ProtocolError, sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../../../i18n.js";
import { urlHasSecret } from "../../../workspace/capabilities/secrets.js";
import { MAX_REDIRECT_LENGTH, MAX_REDIRECTS, parseRedirectUris } from "../../oauth-flow.js";
import { parseClientList, parseCreatedClient, parseOAuthStatus, type CreatedClient, type OAuthClient } from "../../oauth.js";
import { shown } from "../../oauth-consent.js";
import { clientSetupOf, type ClientSetup } from "../../presentation/oauth-page.js";
import type { EditorAdapter, Loaded, Outcome } from "../adapter.js";
import type { EditorBanner } from "../protocol.js";

export interface OAuthClientDraft { name: string; uris: string[] }
export interface OAuthClientData { maxUris: number; setup?: ClientSetup }

export interface OAuthClientEditorDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Fetches the client list the Control Center shows. */
  refresh(): Promise<void>;
  /** Shows where OAuth is turned on; the editor tab and its draft stay. */
  openSetup(): void;
}

const HOME = { route: "authentication", tab: "ids" } as const;
const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x) => b.includes(x));

const check = (draft: OAuthClientDraft): { uris: string[]; errors: Record<string, string>; problem?: string } => {
  const parsed = parseRedirectUris(draft.uris);
  const errors: Record<string, string> = {};
  const name = draft.name.trim();
  // The gateway keeps 100 characters and refuses more than 200 bytes.
  if (name.length > 100 || Buffer.byteLength(name) > 200) errors.name = t("editor.oauth_client.name_too_long");
  parsed.problems.forEach((p, i) => { if (p !== undefined) errors[`uri.${i}`] = p; });
  return { uris: parsed.uris, errors, ...(parsed.problem !== undefined ? { problem: parsed.problem } : {}) };
};

export function createOAuthClientAdapter(d: OAuthClientEditorDeps): EditorAdapter<OAuthClientDraft> {
  /** Creations whose outcome is not known, by their redirect URIs: the client ids that existed before each attempt. */
  const unknown: { uris: string[]; before: Set<string> }[] = [];

  const clients = async (): Promise<OAuthClient[]> => {
    const list = parseClientList(await d.gateway("oauth.clients", {}));
    if (!list) throw new ProtocolError("InvalidRequest", t("editor.oauth_client.list_unreadable"));
    return list.clients;
  };

  /** What the gateway says now; `undefined` when it cannot be read, which blocks nothing: the create itself answers. */
  const setupNow = async (): Promise<{ setup: ClientSetup | undefined } | undefined> => {
    try {
      const status = parseOAuthStatus(await d.gateway("oauth.status", {}));
      return status ? { setup: clientSetupOf(status) } : undefined;
    } catch { return undefined; }
  };
  const notRunning = (): EditorBanner => ({ tone: "warn", title: t("editor.oauth_client.not_running_title"), text: t("editor.oauth_client.not_running_recovery") });
  // `UnsupportedCapability` below: the gateway has no running OAuth server, so nothing was written. `continue` keeps the draft and
  // reloads, which shows how to get it running.
  /** The form's setup notice already says it when the status can be read; only otherwise does the banner have to. */
  const refused = async (draft: OAuthClientDraft): Promise<Outcome<OAuthClientDraft>> =>
    (await setupNow())?.setup !== undefined ? { type: "continue", draft } : { type: "continue", draft, banner: notRunning() };

  return {
    kind: "oauth-client",
    home: HOME,
    identity: () => "new",

    async load(): Promise<Loaded<OAuthClientDraft>> {
      const setup = (await setupNow())?.setup;
      return {
        draft: { name: "", uris: [""] },
        // Nothing is overwritten by a create.
        revision: "new",
        data: { maxUris: MAX_REDIRECTS, ...(setup !== undefined ? { setup } : {}) } satisfies OAuthClientData,
        title: t("editor.oauth_client.title"),
        crumb: t("editor.oauth_client.crumb"),
      };
    },

    decode(raw) {
      if (typeof raw !== "object" || raw === null || !Object.keys(raw).every((k) => k === "name" || k === "uris")) return undefined;
      const name: unknown = Reflect.get(raw, "name");
      const uris: unknown = Reflect.get(raw, "uris");
      if (typeof name !== "string" || name.length > 512 || urlHasSecret(name)) return undefined;
      if (!Array.isArray(uris) || uris.length > MAX_REDIRECTS) return undefined;
      const rows = uris.filter((u): u is string => typeof u === "string" && u.length <= MAX_REDIRECT_LENGTH && !urlHasSecret(u.trim()));
      return rows.length === uris.length ? { name, uris: rows } : undefined;
    },

    describe(draft) {
      const { uris, errors } = check(draft);
      return {
        primary: t("editor.oauth_client.review"),
        disabled: uris.length === 0 || Object.keys(errors).length > 0,
        footnote: t("editor.oauth_client.uri_count", { count: draft.uris.filter((u) => u.trim() !== "").length }),
        errors,
      };
    },

    async submit({ draft, dialogs, confirmed }) {
      const { uris, errors, problem } = check(draft);
      if (problem !== undefined) errors["uri.0"] ??= problem;
      if (Object.keys(errors).length > 0) return { type: "errors", errors };
      const name = draft.name.trim();

      // An earlier attempt with these URIs may have created the client: look before creating another.
      let before: Set<string>;
      try {
        const existing = await clients();
        const at = unknown.findIndex((x) => sameSet(x.uris, uris));
        if (at >= 0) {
          const made = existing.find((c) => !unknown[at]!.before.has(c.clientId) && sameSet(c.redirectUris, uris));
          if (made) {
            await d.refresh().catch(() => undefined);
            return { type: "errors", banner: { tone: "error", title: t("editor.oauth_client.already_created"), text: t("editor.oauth_client.already_created_detail", { name: shown(made.name, 60) }) } };
          }
        }
        before = new Set(existing.map((c) => c.clientId));
      } catch (e) {
        if (e instanceof ProtocolError && e.code === "UnsupportedCapability") return refused(draft);
        return { type: "errors", banner: { tone: "error", title: t("editor.oauth_client.check_failed"), text: sanitizeDiagnostic(e instanceof Error ? e.message : t("common.request_failed")) } };
      }
      if (!confirmed) {
        const none = t("common.none");
        return {
          type: "review",
          review: {
            title: t("editor.oauth_client.review_title"),
            note: t("editor.oauth_client.review_note"),
            rows: [
              { label: t("editor.oauth_client.row_name"), current: none, proposed: name === "" ? t("editor.oauth_client.unnamed") : shown(name, 100), changed: true },
              ...uris.map((u, i) => ({ label: t("editor.oauth_client.row_uri", { row: i + 1 }), current: none, proposed: shown(u, MAX_REDIRECT_LENGTH), changed: true })),
            ],
            confirmLabel: t("editor.oauth_client.create"),
          },
        };
      }

      const attempt = { uris, before };
      const earlier = unknown.findIndex((x) => sameSet(x.uris, uris));
      if (earlier >= 0) unknown.splice(earlier, 1);
      let created: CreatedClient | undefined;
      try {
        created = parseCreatedClient(await d.gateway("oauth.clientCreate", { name, redirectUris: uris }));
      } catch (e) {
        // The gateway's own refusal: nothing was created.
        if (e instanceof ProtocolError && e.code === "UnsupportedCapability") return refused(draft);
        if (e instanceof ProtocolError && e.code === "InvalidRequest") throw e;
        unknown.push(attempt);
        return { type: "errors", banner: { tone: "warn", title: t("editor.oauth_client.unknown_outcome"), text: `${t("editor.oauth_client.unknown_outcome_detail")} ${sanitizeDiagnostic(e instanceof Error ? e.message : t("common.request_failed"))}` } };
      }
      if (!created) {
        unknown.push(attempt);
        return { type: "errors", banner: { tone: "error", title: t("editor.oauth_client.unreadable"), text: t("editor.oauth_client.unreadable_detail") } };
      }
      await dialogs.reveal(
        t("ui.oauth_flow.client_created", { created: shown(created.client.name, 60) }),
        t("ui.oauth_flow.the_secret_is_shown_only_now"),
        [{ label: t("ui.oauth_flow.copy_client_id"), text: created.client.clientId }, { label: t("ui.oauth_flow.copy_secret"), text: created.clientSecret }],
      );
      // The client exists whatever the list says.
      await d.refresh().catch(() => undefined);
      return { type: "done", focus: { ...HOME, id: created.client.clientId } };
    },

    async action(id) {
      if (id === "setup") { d.openSetup(); return undefined; }
      if (id !== "recheck") return undefined;
      const now = await setupNow();
      // No reload: it would drop the hint of a setup that may still be needed.
      if (!now) return { banner: { tone: "warn", title: t("editor.oauth_client.status_unknown") } };
      return { reload: true, banner: now.setup === undefined ? { tone: "ok", title: t("editor.oauth_client.running_now") } : null };
    },
  };
}
