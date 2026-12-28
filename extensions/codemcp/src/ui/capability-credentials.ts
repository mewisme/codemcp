// Credentials of upstream MCP servers. A secret lives only in the editor's SecretStorage, together with the server it was
// typed for (alias, origin or command digest, and for a project definition the folder), in one value so the two can never
// disagree. It leaves only in `capabilities.credential.set` over this window's own gateway link, and only while the server
// still is what it was typed for. The gateway keeps it in memory, so every new link sends it again. No secret is read into a
// page, a log line or an error text. Free of `vscode`.
import { createHash } from "node:crypto";
import { ProtocolError } from "@codemcp/protocol";
import { t } from "../i18n.js";
import type { CapAuthType, CapServer } from "./capabilities-model.js";
import { validateSecret } from "./model-api.js";

/** What is remembered about a stored credential; never the secret. */
export interface CredentialName { alias: string; ref: string }
export interface CredentialRecord extends CredentialName {
  kind: CapAuthType;
  /** URL origin of an HTTP server, definition digest of a stdio one. */
  origin: string;
  /** Folder of a project definition: the same command line in another folder is another program. */
  where?: string;
}

export interface CapabilityCredentialDeps {
  secrets: { get(key: string): PromiseLike<string | undefined>; store(key: string, value: string): PromiseLike<void>; delete(key: string): PromiseLike<void> };
  names: { load(): readonly CredentialName[]; save(names: readonly CredentialName[]): PromiseLike<void> };
  request(method: string, payload: Record<string, unknown>): Promise<unknown>;
  /** This window is linked to the gateway and is the active one: from any other the gateway takes no credential. */
  attached(): boolean;
  /** The servers the gateway knows now. */
  servers(): Promise<readonly CapServer[]>;
  /** The folder a project definition of this server belongs to; undefined for a global one. */
  folderOf(server: CapServer): string | undefined;
  changed(): void;
  log(line: string): void;
}

export type Delivery = "delivered" | "detached";
export interface CredentialIssue { alias: string; why: string }

export const keyOf = (n: CredentialName): string => `codemcp.capability.${n.alias}.${n.ref}`;
export const CREDENTIAL_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** OAuth tokens are an opaque object of the gateway's; kept and sent back as JSON. */
const MAX_TOKENS = 32 * 1024;
const tokenText = (tokens: unknown): string | undefined => {
  if (typeof tokens !== "object" || tokens === null || Array.isArray(tokens)) return undefined;
  const text = JSON.stringify(tokens);
  return Buffer.byteLength(text) <= MAX_TOKENS ? text : undefined;
};

/** What a credential of this server is bound to, or undefined when the server has nothing to bind to. */
export function originOf(server: Pick<CapServer, "transport" | "target" | "digest">): string | undefined {
  if (server.transport === "stdio") return server.digest || undefined;
  try {
    const u = new URL(server.target);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

const scrub = (text: string, secret: string): string => (secret === "" ? text : text.split(secret).join("***"));
const digestOf = (secret: string): string => createHash("sha256").update(secret).digest("hex");

export class CapabilityCredentials {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly problems = new Map<string, CredentialIssue>();
  /** Digest of what the gateway already has over this link: neither a change event nor storing what the gateway itself reported sends it again. */
  private readonly delivered = new Map<string, string>();
  /** The sign-ins this window started, by alias: the tokens of one may arrive as an event only, when its request took too long. */
  private readonly signingIn = new Map<string, CapServer>();

  constructor(private readonly d: CapabilityCredentialDeps) {}

  issues(): CredentialIssue[] { return [...this.problems.values()]; }
  /** Aliases that have a stored credential (names only). */
  saved(): string[] { return [...new Set(this.d.names.load().map((n) => n.alias))]; }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async push(record: CredentialRecord, secret: string): Promise<Delivery> {
    const key = keyOf(record);
    this.delivered.delete(key);
    if (!this.d.attached()) return "detached";
    try {
      await this.d.request("capabilities.credential.set", { credentialRef: record.ref, alias: record.alias, origin: record.origin, kind: record.kind, secret });
      this.delivered.set(key, digestOf(secret));
      this.problems.delete(key);
      this.d.changed();
      return "delivered";
    } catch (e) {
      // The lease went to another window meanwhile. That says nothing about the credential; it is sent when the lease is back.
      if (e instanceof ProtocolError && e.code === "NotActive") return "detached";
      const why = scrub(e instanceof Error ? e.message : t("common.request_failed"), secret);
      this.problems.set(key, { alias: record.alias, why });
      this.d.log(`capability credentials: the gateway did not accept the credential of ${record.alias} (${why})`);
      this.d.changed();
      throw new Error(why, { cause: e });
    }
  }

  /** Stores the typed secret bound to what the server is now, then sends it. */
  set(server: CapServer, ref: string, raw: string): Promise<Delivery> {
    return this.serial(async () => {
      const secret = raw.trim();
      const bad = validateSecret(secret);
      if (bad !== undefined) throw new Error(bad);
      return this.keep(server, ref, secret);
    });
  }

  /** From now on tokens the gateway reports for this server are kept even though none are stored yet. */
  expectTokens(server: CapServer): void { this.signingIn.set(server.alias, server); }

  /** Stores the tokens of a finished authorization, then sends them like any credential. */
  setTokens(server: CapServer, ref: string, tokens: unknown): Promise<Delivery> {
    return this.serial(async () => {
      const secret = tokenText(tokens);
      if (secret === undefined) throw new Error(t("capabilities.credential.cannot_hold"));
      this.signingIn.delete(server.alias);
      return this.keep(server, ref, secret);
    });
  }

  private async keep(server: CapServer, ref: string, secret: string): Promise<Delivery> {
    const record = await this.remember(server, ref, secret);
    this.d.changed();
    return this.push(record, secret);
  }

  private async remember(server: CapServer, ref: string, secret: string): Promise<CredentialRecord> {
    const origin = originOf(server);
    if (!CREDENTIAL_REF.test(ref) || origin === undefined) throw new Error(t("capabilities.credential.cannot_hold"));
    const where = this.d.folderOf(server);
    const record: CredentialRecord = { alias: server.alias, ref, kind: server.auth.type, origin, ...(where !== undefined ? { where } : {}) };
    const names = this.d.names.load();
    if (!names.some((n) => n.alias === record.alias && n.ref === ref)) await this.d.names.save([...names, { alias: record.alias, ref }]);
    await this.d.secrets.store(keyOf(record), JSON.stringify({ ...record, secret }));
    return record;
  }

  /**
   * What the gateway reports about tokens it holds (`capabilities.tokens`): refreshed ones replace the stored ones, null
   * means they were revoked. Only the OAuth record of that server and reference is touched, or made when this window
   * started its sign-in.
   */
  updateTokens(alias: string, ref: string, tokens: unknown): Promise<void> {
    return this.serial(async () => {
      const secret = tokens === null ? null : tokenText(tokens);
      if (secret === undefined) return;
      const url = (tokens as { serverUrl?: unknown } | null)?.serverUrl;
      const name = this.d.names.load().find((n) => n.alias === alias && n.ref === ref);
      const record = name && (await this.stored(name));
      const key = keyOf({ alias, ref });
      const started = this.signingIn.get(alias);
      if (started && secret !== null && typeof url === "string" && originOf({ transport: "streamableHttp", target: url, digest: "" }) === originOf(started)) {
        this.signingIn.delete(alias);
        this.delivered.set(key, digestOf(secret));
        this.problems.delete(key);
        await this.remember(started, ref, secret);
        this.d.changed();
        return;
      }
      if (!name || record?.kind !== "oauth") return;
      if (secret === null) return this.forget(name);
      if (typeof url === "string" && originOf({ transport: "streamableHttp", target: url, digest: "" }) !== record.origin) return;
      if (record.secret === secret) return;
      this.delivered.set(key, digestOf(secret)); // the gateway has these already
      await this.d.secrets.store(keyOf(name), JSON.stringify({ ...record, secret }));
    });
  }

  private async forget(name: CredentialName): Promise<void> {
    await this.d.secrets.delete(keyOf(name));
    await this.d.names.save(this.d.names.load().filter((n) => n.alias !== name.alias || n.ref !== name.ref));
    this.problems.delete(keyOf(name));
    this.delivered.delete(keyOf(name));
    this.signingIn.delete(name.alias);
    this.d.changed();
  }

  /** Removes the credential here first, then tells the gateway to forget it. */
  clear(alias: string, ref: string): Promise<void> {
    return this.serial(async () => {
      await this.forget({ alias, ref });
      if (this.d.attached()) await this.d.request("capabilities.credential.clear", { credentialRef: ref, alias });
    });
  }

  private async stored(name: CredentialName): Promise<(CredentialRecord & { secret: string }) | undefined> {
    const text = await this.d.secrets.get(keyOf(name));
    if (text === undefined) return undefined;
    try {
      const v = JSON.parse(text) as CredentialRecord & { secret: string };
      return typeof v.secret === "string" && typeof v.origin === "string" && v.alias === name.alias && v.ref === name.ref ? v : undefined;
    } catch {
      return undefined;
    }
  }

  /** The gateway forgets secrets with the link. */
  linkLost(): void { this.delivered.clear(); }

  /**
   * Sends every stored credential whose server is still the one it was typed for; the others are reported and kept. A server
   * this window does not show is left alone (its folder may simply not be open here). Resolves the number sent.
   */
  sync(): Promise<number> {
    return this.serial(async () => {
      const names = this.d.names.load();
      if (!this.d.attached() || names.length === 0) return 0;
      const servers = await this.d.servers();
      let sent = 0;
      for (const name of names) {
        const server = servers.find((s) => s.alias === name.alias);
        if (!server) continue;
        const record = await this.stored(name);
        if (!record) continue;
        const key = keyOf(name);
        const { secret, ...rest } = record;
        if (originOf(server) !== record.origin || this.d.folderOf(server) !== record.where || server.auth.type !== record.kind) {
          this.delivered.delete(key);
          if (!this.problems.has(key)) {
            this.problems.set(key, { alias: name.alias, why: t("capabilities.credential.server_changed") });
            this.d.changed();
          }
          continue;
        }
        if (this.delivered.get(key) === digestOf(secret)) continue;
        try { if ((await this.push(rest, secret)) === "delivered") sent++; } catch { /* remembered in `problems` */ }
      }
      return sent;
    });
  }
}
