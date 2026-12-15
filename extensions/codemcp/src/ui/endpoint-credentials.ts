// Where the API keys and header values of model endpoints live and how they reach the gateway. Free of `vscode`.
//   - each lives only in the editor's SecretStorage under a key derived from the endpoint id and the account label or header name
//     (a page can never name a secret key);
//   - each travels only out of the editor, in `managed.endpoint.setCredential` / `setHeader` over this window's own gateway link;
//     the gateway keeps it in memory, so a gateway restart forgets it and the next link sends it again;
//   - none is read into a page model, a setting, a log line or an error text; a failed push is reported (and remembered for the
//     page), never silent. What the page may say is only "saved" (the editor holds it) and "sent" (the gateway reported it).
import { t } from "../i18n.js";
import { ACCOUNT_LABEL, ENDPOINT_ID, HEADER_NAME, parseEndpoints, validateSecret, type Endpoint } from "./backends.js";

export const keyOfAccount = (endpoint: string, account: string): string => `codemcp.endpoint.${endpoint}.account.${account}`;
export const keyOfHeader = (endpoint: string, header: string): string => `codemcp.endpoint.${endpoint}.header.${header}`;

export interface EndpointSecrets {
  get(key: string): Promise<string | undefined>;
  store(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface EndpointCredentialDeps {
  secrets: EndpointSecrets;
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Whether this window has a live gateway link right now. */
  attached(): boolean;
  /** Called after a secret was stored, removed or sent, or a problem changed, so views refetch. */
  changed(): void;
  log(line: string): void;
}

/** What a push could not do, in words that never hold the secret. */
export interface CredentialIssue { what: string; why: string }

const scrub = (text: string, secret: string): string => (secret === "" ? text : text.split(secret).join("***"));

export class EndpointCredentials {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly problems = new Map<string, CredentialIssue>();
  private readonly held = new Set<string>();

  constructor(private readonly d: EndpointCredentialDeps) {}

  /** The problems of the last pushes, one per secret. */
  issues(): CredentialIssue[] { return [...this.problems.values()]; }
  /** The secret storage keys this editor is known to hold a value for (known after a sync or an edit; never the values). */
  saved(): ReadonlySet<string> { return this.held; }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private fail(key: string, what: string, secret: string, e: unknown): Error {
    const why = scrub(e instanceof Error ? e.message : t("common.request_failed"), secret);
    this.problems.set(key, { what, why });
    this.d.log(`model endpoints: the gateway did not accept ${what} (${why})`);
    this.d.changed();
    return new Error(t("ui.endpoint_credentials.the_gateway_could_not_use_what", { what, why }), { cause: e });
  }

  private async push(key: string, what: string, method: string, payload: Record<string, unknown>, secret: string): Promise<void> {
    if (!this.d.attached()) { this.problems.set(key, { what, why: t("common.not_attached_to_the_gateway") }); this.d.changed(); return; }
    try {
      await this.d.gateway(method, { ...payload, secret });
      this.problems.delete(key);
      this.d.changed();
    } catch (e) { throw this.fail(key, what, secret, e); }
  }

  private async pushHeader(key: string, what: string, endpoint: string, name: string, secret: string): Promise<void> {
    if (!this.d.attached()) { this.problems.set(key, { what, why: t("common.not_attached_to_the_gateway") }); this.d.changed(); return; }
    try {
      await this.d.gateway("managed.endpoint.setHeader", { endpoint, name, value: secret });
      this.problems.delete(key);
      this.d.changed();
    } catch (e) { throw this.fail(key, what, secret, e); }
  }

  /** Stores an API key the person typed and sends it. A value that cannot be a key is refused before anything is stored. */
  setKey(endpoint: string, account: string, raw: string): Promise<void> {
    return this.serial(async () => {
      const secret = raw.trim();
      const bad = validateSecret(secret) ?? (ENDPOINT_ID.test(endpoint) && ACCOUNT_LABEL.test(account) ? undefined : t("ui.endpoint_credentials.that_account_cannot_hold_a_key"));
      if (bad !== undefined) throw new Error(bad);
      const key = keyOfAccount(endpoint, account);
      await this.d.secrets.store(key, secret);
      this.held.add(key);
      this.d.changed();
      await this.push(key, t("ui.endpoint_credentials.the_api_key_of_account_on_endpoint", { account, endpoint }), "managed.endpoint.setCredential", { endpoint, account }, secret);
    });
  }

  /** Stores a header value the person typed and sends it. */
  setHeaderValue(endpoint: string, name: string, raw: string): Promise<void> {
    return this.serial(async () => {
      const secret = raw.trim();
      const bad = validateSecret(secret) ?? (ENDPOINT_ID.test(endpoint) && HEADER_NAME.test(name) ? undefined : t("ui.endpoint_credentials.that_header_cannot_hold_a_value"));
      if (bad !== undefined) throw new Error(bad);
      const key = keyOfHeader(endpoint, name);
      await this.d.secrets.store(key, secret);
      this.held.add(key);
      this.d.changed();
      await this.pushHeader(key, t("ui.endpoint_credentials.the_value_of_header_on_endpoint", { name, endpoint }), endpoint, name, secret);
    });
  }

  private async forget(key: string, clear: () => Promise<unknown>, what: string): Promise<void> {
    await this.d.secrets.delete(key);
    this.held.delete(key);
    this.problems.delete(key);
    if (this.d.attached()) {
      try { await clear(); } catch (e) { this.d.log(`model endpoints: could not tell the gateway to forget ${what}`); this.d.changed(); throw e; }
    }
    this.d.changed();
  }

  /** Removes an API key everywhere: storage first, then the gateway (when linked). */
  removeKey(endpoint: string, account: string): Promise<void> {
    return this.serial(() => this.forget(keyOfAccount(endpoint, account), () => this.d.gateway("managed.endpoint.clearCredential", { endpoint, account }), t("ui.endpoint_credentials.an_api_key")));
  }

  removeHeaderValue(endpoint: string, name: string): Promise<void> {
    return this.serial(() => this.forget(keyOfHeader(endpoint, name), () => this.d.gateway("managed.endpoint.clearHeader", { endpoint, name }), t("ui.endpoint_credentials.a_header_value")));
  }

  /** Deletes every secret this editor holds for an endpoint the gateway no longer has (the gateway drops its own with the endpoint). */
  dropEndpoint(e: Pick<Endpoint, "id" | "accounts" | "headers">): Promise<void> {
    return this.serial(async () => {
      for (const a of e.accounts) { const key = keyOfAccount(e.id, a.label); await this.d.secrets.delete(key); this.held.delete(key); this.problems.delete(key); }
      for (const h of e.headers) { const key = keyOfHeader(e.id, h.name); await this.d.secrets.delete(key); this.held.delete(key); this.problems.delete(key); }
      this.d.changed();
    });
  }

  /**
   * Sends every held secret the gateway does not have yet (`force` sends all again). Called on every gateway link and after a
   * secret changed in the store. Resolves the number sent; a failure is remembered per secret and the others still go.
   */
  sync(force = false): Promise<number> {
    return this.serial(async () => {
      if (!this.d.attached()) return 0;
      const list = parseEndpoints(await this.d.gateway("managed.endpoint.list", {}));
      if (list === undefined) throw new Error(t("ui.endpoint_credentials.the_gateway_sent_a_list_of_endpoints"));
      let sent = 0;
      const before = this.held.size;
      for (const e of list.endpoints) {
        for (const a of e.accounts) {
          const key = keyOfAccount(e.id, a.label);
          const secret = (await this.d.secrets.get(key)) ?? "";
          if (secret === "") { this.held.delete(key); continue; }
          this.held.add(key);
          if (a.hasKey && !force) continue;
          try { await this.push(key, t("ui.endpoint_credentials.the_api_key_of_account_on_endpoint", { account: a.label, endpoint: e.id }), "managed.endpoint.setCredential", { endpoint: e.id, account: a.label }, secret); sent++; } catch { /* remembered in `problems` */ }
        }
        for (const h of e.headers) {
          const key = keyOfHeader(e.id, h.name);
          const secret = (await this.d.secrets.get(key)) ?? "";
          if (secret === "") { this.held.delete(key); continue; }
          this.held.add(key);
          if (h.hasSecret && !force) continue;
          try { await this.pushHeader(key, t("ui.endpoint_credentials.the_value_of_header_on_endpoint", { name: h.name, endpoint: e.id }), e.id, h.name, secret); sent++; } catch { /* remembered in `problems` */ }
        }
      }
      if (this.held.size !== before) this.d.changed();
      return sent;
    });
  }
}
