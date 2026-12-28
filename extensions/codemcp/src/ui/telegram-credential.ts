// The Telegram bot token: where it lives and how it reaches the gateway. Free of `vscode`.
//   - it lives only in the editor's SecretStorage under ONE fixed key (a page can never name a secret key);
//   - it travels only out of the editor, in `telegram.setCredential`, over this window's own gateway link; the gateway keeps it in
//     memory, so a gateway restart forgets it and the next link sends it again;
//   - it is never read into a page model, a setting, a log line or an error text: every message about a failure is scrubbed of it.
import { createHash } from "node:crypto";
import { t } from "../i18n.js";
import { checkSecret } from "./forms/registry.js";
import { scrubToken, telegramError, type TelegramClient, type TelegramStatus } from "./telegram.js";

/** SecretStorage key of the Telegram bot token. */
export const TELEGRAM_TOKEN_SECRET = "codemcp.telegram.botToken";

export interface TelegramSecrets {
  get(): Promise<string | undefined>;
  store(value: string): Promise<void>;
  delete(): Promise<void>;
}

export interface CredentialDeps {
  secrets: TelegramSecrets;
  client: Pick<TelegramClient, "setCredential" | "clearCredential">;
  /** Whether this window has a live gateway link right now. */
  attached(): boolean;
  /** Called after the token was stored, removed or sent, so views refetch. */
  changed(): void;
  log(line: string): void;
}

const fingerprint = (token: string): string => createHash("sha256").update(token).digest("hex");

export class TelegramCredential {
  /** What the current gateway link was last sent (a hash, never the token); empty when nothing was sent on this link. */
  private sent = "";
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly d: CredentialDeps) {}

  async configured(): Promise<boolean> {
    return ((await this.d.secrets.get()) ?? "").length > 0;
  }

  /** The gateway link went away: it forgot the token, so the next link sends it again. */
  linkDown(): void { this.sent = ""; }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Stores a token the person typed and sends it. A value that cannot be a bot token is refused before anything is stored. */
  set(raw: string): Promise<TelegramStatus | undefined> {
    return this.serial(async () => {
      const token = raw.trim();
      const bad = checkSecret("telegram.botToken", token);
      if (bad !== undefined) throw new Error(bad);
      await this.d.secrets.store(token);
      this.sent = "";
      this.d.changed();
      return this.push(token);
    });
  }

  /** Removes the token everywhere: storage first, then the gateway (when linked), which then needs a token again. */
  remove(): Promise<void> {
    return this.serial(async () => {
      await this.d.secrets.delete();
      this.sent = "";
      if (this.d.attached()) {
        try { await this.d.client.clearCredential(); } catch (e) { this.d.log(`telegram: could not tell the gateway to forget the token (${telegramError(e)})`); throw e; }
      }
      this.d.changed();
    });
  }

  /**
   * Sends the stored token if this link has not had it yet. Called on every gateway link and after the secret changed; the
   * gateway ignores the token it already runs with, so a second window disturbs nothing. `force` (Reconnect) sends it again
   * and restarts the bot. Resolves `undefined` when there is nothing to send or no link.
   */
  sync(force = false): Promise<TelegramStatus | undefined> {
    return this.serial(async () => {
      if (!this.d.attached()) return undefined;
      const token = (await this.d.secrets.get()) ?? "";
      if (token === "") return undefined;
      if (!force && this.sent === fingerprint(token)) return undefined;
      return this.push(token, force);
    });
  }

  private async push(token: string, restart = false): Promise<TelegramStatus | undefined> {
    if (!this.d.attached()) return undefined;
    try {
      const status = await this.d.client.setCredential(token, restart);
      this.sent = fingerprint(token);
      this.d.changed();
      return status;
    } catch (e) {
      this.sent = "";
      const why = scrubToken(telegramError(e, token), token);
      this.d.log(`telegram: the gateway did not accept the bot token (${why})`);
      throw new Error(t("ui.telegram_credential.the_gateway_could_not_use_the", { why }), { cause: e });
    }
  }
}
