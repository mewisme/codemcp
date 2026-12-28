// Where the API keys and header values of model endpoints live and how they reach the gateway. Free of `vscode`.
//   - each lives only in the editor's SecretStorage under a key derived from the endpoint id and the account label or header name
//     (a page can never name a secret key);
//   - each travels only out of the editor, in `model.endpoint.setCredential` / `setHeader` over this window's own gateway link;
//     the gateway keeps it in memory, so a gateway restart forgets it and the next link sends it again;
//   - none is read into a page model, a setting, a log line or an error text; a failed push is reported (and remembered for the
//     page), never silent. What the page may say is only "saved" (the editor holds it) and "sent" (the gateway reported it).
import { t } from "../i18n.js";
import { ACCOUNT_LABEL, ENDPOINT_ID, FAMILIES, HEADER_NAME, parseEndpoints, validateSecret, type Endpoint } from "./model-api.js";

export const keyOfAccount = (endpoint: string, account: string): string => `codemcp.endpoint.${endpoint}.account.${account}`;
export const keyOfHeader = (endpoint: string, header: string): string => `codemcp.endpoint.${endpoint}.header.${header}`;
/** Where a stored secret is bound to: a secret is only ever sent to the protocol and address it was typed for. */
export const destinationOf = (e: Pick<Endpoint, "family" | "baseUrl">): string => `${e.family} ${e.baseUrl}`;
/** No account label or header name holds a `#`, so this is never the key of another secret. */
const BINDING = "#destination";
const bindingKey = (key: string): string => `${key}${BINDING}`;
/** Where earlier versions kept the binding: also the key of the account whose label ends like this. */
const OLD_BINDING = ".destination";
/** Binding held while a secret moves to another destination; it matches none (a destination has a space). */
const REBINDING = "rebinding";
const isBinding = (value: string): boolean => value === REBINDING || FAMILIES.some((f) => value.startsWith(`${f} `));
const wireDestination = (destination: string): { family: string; baseUrl: string } => {
  const at = destination.indexOf(" ");
  return { family: destination.slice(0, at), baseUrl: destination.slice(at + 1) };
};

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
  /** Secret key NAMES (never values) whose deletion failed, kept across restarts so the cleanup can be retried. */
  orphans?: NameStore;
  /** Names of typed secrets the gateway has not accepted yet: they are sent even when it already holds an older value. */
  undelivered?: NameStore;
}

export interface NameStore { load(): readonly string[]; save(keys: readonly string[]): PromiseLike<void> }

/** A set of secret key names that other windows change too: always read from the store, never cached. In memory without one. */
class Names {
  private readonly store: NameStore;
  constructor(store?: NameStore) {
    let memory: readonly string[] = [];
    this.store = store ?? { load: () => memory, save: async (keys) => { memory = keys; } };
  }
  has(key: string): boolean { return this.store.load().includes(key); }
  all(): string[] { return [...this.store.load()]; }
  async change(add: readonly string[], remove: readonly string[]): Promise<void> {
    const next = new Set(this.store.load());
    let dirty = false;
    for (const key of add) if (!next.has(key)) { next.add(key); dirty = true; }
    for (const key of remove) dirty = next.delete(key) || dirty;
    if (dirty) await this.store.save([...next]);
  }
}

/** `detached`: saved in the editor; it is sent when this window is linked to the gateway. */
export type Delivery = "delivered" | "detached";

/** What a push could not do, in words that never hold the secret. */
export interface CredentialIssue { what: string; why: string }

const scrub = (text: string, secret: string): string => (secret === "" ? text : text.split(secret).join("***"));

export class EndpointCredentials {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly problems = new Map<string, CredentialIssue>();
  private readonly held = new Set<string>();
  private readonly leftover: Names;
  private readonly pending: Names;

  constructor(private readonly d: EndpointCredentialDeps) {
    this.leftover = new Names(d.orphans);
    this.pending = new Names(d.undelivered);
  }

  /** The problems of the last pushes, one per secret. */
  issues(): CredentialIssue[] { return [...this.problems.values()]; }
  /** The secret storage keys this editor is known to hold a value for (known after a sync or an edit; never the values). */
  saved(): ReadonlySet<string> { return this.held; }
  /** Secrets of removed profiles the editor could not delete yet (names only). */
  orphans(): string[] { return this.leftover.all(); }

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

  /** Sends a secret with the destination it was typed for; the gateway refuses it when the profile is elsewhere by now. */
  private async push(key: string, what: string, method: string, payload: Record<string, unknown>, field: "secret" | "value", secret: string, destination: string): Promise<Delivery> {
    if (!this.d.attached()) { this.problems.set(key, { what, why: t("common.not_attached_to_the_gateway") }); this.d.changed(); return "detached"; }
    try {
      await this.d.gateway(method, { ...payload, ...wireDestination(destination), [field]: secret });
      await this.pending.change([], [key]);
      this.problems.delete(key);
      this.d.changed();
      return "delivered";
    } catch (e) { throw this.fail(key, what, secret, e); }
  }

  /** Where the secret under `key` is bound to. A binding an earlier version left is moved to its own key first. */
  private async bindingOf(key: string): Promise<string | undefined> {
    const bound = await this.d.secrets.get(bindingKey(key));
    if (bound !== undefined) return bound;
    const old = await this.d.secrets.get(key + OLD_BINDING);
    if (old === undefined || !isBinding(old)) return undefined;
    await this.d.secrets.store(bindingKey(key), old);
    await this.d.secrets.delete(key + OLD_BINDING);
    return old;
  }

  /** Makes `key` hold its own secret only: an earlier version may have left the binding of another one there. */
  private async vacate(key: string): Promise<void> {
    if (key.endsWith(OLD_BINDING)) await this.bindingOf(key.slice(0, -OLD_BINDING.length));
  }

  /** Stores in an order that never leaves a secret bound to a destination it was not typed for, even when a write fails. */
  private async keep(key: string, secret: string, destination: string): Promise<void> {
    await this.vacate(key);
    const binding = bindingKey(key);
    const moved = (await this.bindingOf(key)) !== destination;
    if (moved) await this.d.secrets.store(binding, REBINDING);
    // Recorded before the value: another window reacting to the change must already see that it is new.
    await this.pending.change([key], []);
    await this.d.secrets.store(key, secret);
    if (moved) await this.d.secrets.store(binding, destination);
    this.held.add(key);
    await this.leftover.change([], [key]);
    this.d.changed();
  }

  /**
   * Stores an API key the person typed, bound to the destination of its profile. Nothing is sent. A value that cannot be a key is
   * refused before anything is stored, and a storage failure leaves what was stored before.
   */
  storeKey(endpoint: string, account: string, raw: string, destination: string): Promise<void> {
    return this.serial(async () => {
      const secret = raw.trim();
      const bad = validateSecret(secret) ?? (ENDPOINT_ID.test(endpoint) && ACCOUNT_LABEL.test(account) ? undefined : t("ui.endpoint_credentials.that_account_cannot_hold_a_key"));
      if (bad !== undefined) throw new Error(bad);
      await this.keep(keyOfAccount(endpoint, account), secret, destination);
    });
  }

  /** Sends the stored key of an account. A refusal of the gateway throws; the key stays stored. */
  deliverKey(endpoint: string, account: string): Promise<Delivery> {
    return this.serial(async () => {
      const key = keyOfAccount(endpoint, account);
      await this.vacate(key);
      const secret = (await this.d.secrets.get(key)) ?? "";
      if (secret === "") throw new Error(t("ui.endpoint_credentials.no_key_is_stored_for_this_account"));
      const what = t("ui.endpoint_credentials.the_api_key_of_account_on_endpoint", { account, endpoint });
      const bound = await this.bindingOf(key);
      if (bound === undefined || bound === REBINDING) throw new Error(t("common.failure_detail", { failure: what, detail: t("ui.endpoint_credentials.the_address_changed_enter_it_again") }));
      return this.push(key, what, "model.endpoint.setCredential", { endpoint, account }, "secret", secret, bound);
    });
  }

  /** Stores a header value the person typed, bound to the destination of its profile, and sends it. */
  setHeaderValue(endpoint: string, name: string, raw: string, destination: string): Promise<Delivery> {
    return this.serial(async () => {
      const secret = raw.trim();
      const bad = validateSecret(secret) ?? (ENDPOINT_ID.test(endpoint) && HEADER_NAME.test(name) ? undefined : t("ui.endpoint_credentials.that_header_cannot_hold_a_value"));
      if (bad !== undefined) throw new Error(bad);
      const key = keyOfHeader(endpoint, name);
      await this.keep(key, secret, destination);
      return this.push(key, t("ui.endpoint_credentials.the_value_of_header_on_endpoint", { name, endpoint }), "model.endpoint.setHeader", { endpoint, name }, "value", secret, destination);
    });
  }

  private async erase(key: string): Promise<void> {
    await this.vacate(key);
    await this.bindingOf(key);
    await this.d.secrets.delete(key);
    await this.d.secrets.delete(bindingKey(key));
    await this.pending.change([], [key]);
    this.held.delete(key);
    this.problems.delete(key);
  }

  private async forget(key: string, clear: () => Promise<unknown>, what: string): Promise<void> {
    await this.erase(key);
    if (this.d.attached()) {
      try { await clear(); } catch (e) { this.d.log(`model endpoints: could not tell the gateway to forget ${what}`); this.d.changed(); throw e; }
    }
    this.d.changed();
  }

  /** Removes an API key everywhere: storage first, then the gateway (when linked). */
  removeKey(endpoint: string, account: string): Promise<void> {
    return this.serial(() => this.forget(keyOfAccount(endpoint, account), () => this.d.gateway("model.endpoint.clearCredential", { endpoint, account }), t("ui.endpoint_credentials.an_api_key")));
  }

  /**
   * Deletes every secret this editor holds for an endpoint (removed, or moved to another address). Each one is tried; those that
   * could not be deleted are remembered for `retryCleanup` and their number is returned.
   */
  dropEndpoint(e: { id: string; accounts: readonly { label: string }[]; headers: readonly { name: string }[] }): Promise<number> {
    return this.serial(() => this.eraseAll([...e.accounts.map((a) => keyOfAccount(e.id, a.label)), ...e.headers.map((h) => keyOfHeader(e.id, h.name))]));
  }

  /** Tries again to delete the secrets a cleanup left behind; returns how many are still there. */
  retryCleanup(): Promise<number> {
    return this.serial(() => this.eraseAll(this.leftover.all()));
  }

  private async eraseAll(keys: readonly string[]): Promise<number> {
    const failed: string[] = [];
    const erased: string[] = [];
    for (const key of keys) {
      try { await this.erase(key); erased.push(key); } catch { failed.push(key); this.d.log("model endpoints: a stored secret could not be deleted yet"); }
    }
    await this.leftover.change(failed, erased);
    this.d.changed();
    return failed.length;
  }

  /** The stored value, when it may be sent to this destination. A secret stored before bindings existed is bound on first use. */
  private async sendable(key: string, what: string, destination: string): Promise<string> {
    await this.vacate(key);
    const secret = this.leftover.has(key) ? "" : ((await this.d.secrets.get(key)) ?? "");
    if (secret === "") { this.held.delete(key); return ""; }
    this.held.add(key);
    const bound = await this.bindingOf(key);
    if (bound === undefined) await this.d.secrets.store(bindingKey(key), destination);
    else if (bound !== destination) {
      this.problems.set(key, { what, why: t("ui.endpoint_credentials.the_address_changed_enter_it_again") });
      this.d.changed();
      return "";
    }
    return secret;
  }

  /**
   * Sends every held secret the gateway does not have yet, or has an older value of (`force` sends all again). Called on every
   * gateway link and after a secret changed in the store (`changed` is that storage key, so a replacement made by another
   * window is sent). Resolves the number sent; a failure is remembered per secret and the others still go.
   */
  sync(force = false, changed?: string): Promise<number> {
    const replaced = changed?.endsWith(BINDING) ? changed.slice(0, -BINDING.length) : changed;
    return this.serial(async () => {
      if (!this.d.attached()) return 0;
      const list = parseEndpoints(await this.d.gateway("model.endpoint.list", {}));
      if (list === undefined) throw new Error(t("ui.endpoint_credentials.the_gateway_sent_a_list_of_endpoints"));
      // The stored profiles could not be read: what is listed says nothing about which secrets are still needed. All stay.
      if (list.fault !== null) return 0;
      let sent = 0;
      const before = this.held.size;
      for (const e of list.endpoints) {
        const to = destinationOf(e);
        for (const a of e.accounts) {
          const key = keyOfAccount(e.id, a.label);
          const what = t("ui.endpoint_credentials.the_api_key_of_account_on_endpoint", { account: a.label, endpoint: e.id });
          const secret = await this.sendable(key, what, to);
          if (secret === "" || (a.hasKey && !force && key !== replaced && !this.pending.has(key))) continue;
          try { await this.push(key, what, "model.endpoint.setCredential", { endpoint: e.id, account: a.label }, "secret", secret, to); sent++; } catch { /* remembered in `problems` */ }
        }
        for (const h of e.headers) {
          const key = keyOfHeader(e.id, h.name);
          const what = t("ui.endpoint_credentials.the_value_of_header_on_endpoint", { name: h.name, endpoint: e.id });
          const secret = await this.sendable(key, what, to);
          if (secret === "" || (h.hasSecret && !force && key !== replaced && !this.pending.has(key))) continue;
          try { await this.push(key, what, "model.endpoint.setHeader", { endpoint: e.id, name: h.name }, "value", secret, to); sent++; } catch { /* remembered in `problems` */ }
        }
      }
      if (this.held.size !== before) this.d.changed();
      return sent;
    });
  }
}
