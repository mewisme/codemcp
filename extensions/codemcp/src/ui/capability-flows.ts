// What the capability commands do. Every effect (a gateway method, a file write, opening a browser, a secret) starts here,
// behind its own question: the Control Center page only names a server or definition. Free of `vscode`.
import { promises as fsp } from "node:fs";
import { basename } from "node:path";
import { ProtocolError, sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../i18n.js";
import type { DiscoveryRoot } from "../workspace/capabilities/discovery.js";
import { applyServerEdit, editMcpText, readMcpFile, type EditTarget, type ServerEdit } from "../workspace/capabilities/edit.js";
import { visible } from "./escape.js";
import { previewImport } from "../workspace/capabilities/import.js";
import { isConfigPath, PROJECT_LAYOUT, type ConfigScope, type GlobalDir } from "../workspace/capabilities/layout.js";
import { readContained } from "../workspace/capabilities/read.js";
import { isSecretEnv, urlHasSecret } from "../workspace/capabilities/secrets.js";
import { applyBundle, parseBundle, planBundle, planLock, planRemoval, removeBundle, writeLock, type BundlePlan } from "./capability-bundles.js";
import { bundleKey, callerKey, definitionKey, findDefinition, findServer, isObject, LOCK_PATHS, parseInstalledBundles, readTools, SERVER_ID, trustState, type CapBundle, type CapReview, type CapDefinition, type CapScope, type CapServer, type CapSnapshot, type CapSource } from "./capabilities-model.js";
import { CREDENTIAL_REF, type CapabilityCredentials } from "./capability-credentials.js";
import { searchRegistry, type RegistryEntry, type RegistryPage } from "./capability-registry.js";
import type { FlowUi } from "./operations-flow.js";
import type { InputRequest } from "./page-dialogs.js";
import { scopeWord } from "./presentation/capabilities-page.js";
import { plain } from "./presentation/copy.js";

/** Tools every profile keeps. */
const FIXED_TOOLS: ReadonlySet<string> = new Set(["search", "execute", "wait", "workspace_info", "agent_checkpoint", "agent_reasoning", "agent_complete"]);

/** Every definition of that profile name, so a change to one of them shows. */
const profileDigests = (snapshot: CapSnapshot, name: string): string =>
  snapshot.definitions.filter((x) => x.kind === "profile" && x.name === name).map((x) => `${x.scope}:${x.root ?? ""}:${x.state}:${x.digest}`).sort().join("\n");

export interface CapabilityFlowDeps {
  ui: FlowUi & { input(o: InputRequest): Promise<string | undefined> };
  trusted(): boolean;
  /** `codemcp.capabilities.enabled`. */
  enabled(): boolean;
  roots(): DiscoveryRoot[];
  globalDir(): GlobalDir;
  request(method: string, payload: Record<string, unknown>): Promise<unknown>;
  /** Sends the definition files now, so what the gateway answers next is about what is on disk. */
  sync(): Promise<void>;
  /** A fresh `capabilities.snapshot`; rejects when it cannot be read. */
  snapshot(): Promise<CapSnapshot>;
  credentials: CapabilityCredentials;
  isDirty(path: string): boolean;
  openFile(path: string, offset: number): Promise<void>;
  openExternal(url: string): Promise<boolean>;
  /** Opens the form editor on a server's own definition; false when it does not come from an `mcp.json`. */
  editServer(server: CapServer): boolean;
  /** Opens `text` whole in a read-only document and asks there, so the person can read all of it before answering. */
  review(title: string, name: string, text: string, confirm: string): Promise<boolean>;
  pickBundleFile(): Promise<string | undefined>;
  search?: (search: string, cursor?: string) => Promise<RegistryPage>;
  /** Something changed: the views read again. */
  changed(): void;
  log(line: string): void;
}

type Json = Record<string, unknown>;
type ServerAction = "connect" | "disconnect" | "refresh";
export type ServerWrite = "override" | "enable" | "disable" | "remove";

const RANK: Record<ConfigScope, number> = { global: 0, project: 1, projectLocal: 2 };
const MAX_DIFF_LINES = 60;
const failure = (e: unknown): string => plain(sanitizeDiagnostic(e instanceof Error ? e.message : t("common.request_failed")), 300);
const scopeName = (scope: ConfigScope): string => (scope === "global" ? t("capabilities.scope.global") : scope === "project" ? t("capabilities.scope.project") : t("capabilities.scope.project_local"));
const isConfigScope = (v: string): v is ConfigScope => v === "global" || v === "project" || v === "projectLocal";

export interface Destination { target: EditTarget; label: string }

/** Where the browser is sent back after an authorization. Nothing listens there: the person copies the address. */
export const OAUTH_REDIRECT_URI = "http://127.0.0.1:33419/codemcp/oauth";
const SECURE_URL = /^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i;
/** An address that parses and is HTTPS, or HTTP on this machine. (`URL.canParse` is newer than the Node of the oldest supported editor.) */
export function isSecureUrl(value: string): boolean {
  if (!SECURE_URL.test(value)) return false;
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

/** Where a definition may be written: global, and both project layers of every local folder of a trusted window. */
export function destinations(d: Pick<CapabilityFlowDeps, "trusted" | "roots" | "globalDir">): Destination[] {
  const out: Destination[] = [];
  const global = d.globalDir().dir;
  if (global !== undefined) out.push({ target: { scope: "global", base: global }, label: scopeName("global") });
  if (!d.trusted()) return out;
  const local = d.roots().filter((r) => r.path !== null);
  for (const root of local) {
    for (const { scope } of PROJECT_LAYOUT) out.push({ target: { scope, base: root.path! }, label: local.length > 1 ? `${scopeName(scope)} · ${root.name}` : scopeName(scope) });
  }
  return out;
}

/** The directory and relative segments of the file a definition came from. */
export function sourceLocation(d: Pick<CapabilityFlowDeps, "roots" | "globalDir">, source: CapSource): { base: string; segs: string[]; scope: ConfigScope } | undefined {
  const { scope, path } = source;
  if (!isConfigScope(scope)) return undefined;
  const segs = path.split("/");
  if (scope === "global") {
    const base = d.globalDir().dir;
    return base !== undefined && isConfigPath(segs) ? { base, segs, scope } : undefined;
  }
  // By folder, not index: after a folder change an old index names another project.
  const base = d.roots().find((r) => r.path !== null && r.path === source.folder)?.path;
  const dir = PROJECT_LAYOUT.find((l) => l.scope === scope)!.dir;
  return base !== null && base !== undefined && segs[0] === dir && isConfigPath(segs.slice(1)) ? { base, segs, scope } : undefined;
}

/** The character offset of a JSON pointer in valid JSON text (the key of an object member), or 0. */
export function pointerOffset(text: string, pointer: string): number {
  const wanted = pointer.split("/").slice(1).map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
  if (wanted.length === 0) return 0;
  const path: (string | number)[] = [];
  let last: { value: string; at: number } | undefined;
  for (const m of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:,]|[^\s{}[\]:,"]+/g)) {
    const token = m[0];
    if (token === "{") path.push("");
    else if (token === "[") path.push(0);
    else if (token === "}" || token === "]") path.pop();
    else if (token === ",") {
      const top = path.at(-1);
      if (typeof top === "number") path[path.length - 1] = top + 1;
    } else if (token === ":" && last) {
      path[path.length - 1] = JSON.parse(last.value) as string;
      if (path.length === wanted.length && path.every((p, i) => String(p) === wanted[i])) return last.at;
    }
    last = token.startsWith('"') ? { value: token, at: m.index } : undefined;
  }
  return 0;
}

/** A line of a definition file as a question may show it: no secret value of an existing file reaches a dialog. */
function maskLine(line: string): string {
  const m = /^(\s*"((?:[^"\\]|\\.)*)"\s*:\s*)"((?:[^"\\]|\\.)*)"(,?)$/.exec(line);
  if (m && m[2] !== "credentialRef" && (isSecretEnv(m[2]!, m[3]!) || urlHasSecret(m[3]!))) return `${m[1]}"•••"${m[4]}`;
  const value = /^(\s*)"((?:[^"\\]|\\.)*)"(,?)$/.exec(line);
  return value && (isSecretEnv("", value[2]!) || urlHasSecret(value[2]!)) ? `${value[1]}"•••"${value[3]}` : line;
}

/** The changed lines with two lines of context, bounded. */
export function lineDiff(before: string | null, after: string): string {
  const a = before === null ? [] : before.replace(/^\uFEFF/, "").split(/\r?\n/);
  const b = after.replace(/^\uFEFF/, "").split(/\r?\n/);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const lines = [
    ...a.slice(Math.max(0, head - 2), head).map((l) => `  ${l}`),
    ...a.slice(head, a.length - tail).map((l) => `- ${l}`),
    ...b.slice(head, b.length - tail).map((l) => `+ ${l}`),
    ...a.slice(a.length - tail, a.length - tail + 2).map((l) => `  ${l}`),
  ].map((l) => `${l.slice(0, 2)}${visible(maskLine(l.slice(2)).slice(0, 160))}`);
  return lines.length > MAX_DIFF_LINES ? [...lines.slice(0, MAX_DIFF_LINES), "…"].join("\n") : lines.join("\n");
}

/** Longest question a dialog still shows whole; a longer one is read in a document. */
const DIALOG_CHARS = 3000;
const DIALOG_LINES = 40;

/** One value of a definition, whole: quoted when spaces or control characters would make it read differently. */
// eslint-disable-next-line no-control-regex
const exact = (value: string): string => visible(value === "" || /[\s"\u0000-\u001f\u2028\u2029]/.test(value) ? JSON.stringify(value) : value);

/** Every part of a server definition that trusting it allows, for the trust question. Nothing is shortened. */
export function describeReview(review: CapReview): string[] {
  const out: string[] = [];
  if (review.argv) out.push(t("capabilities.detail.command", { command: review.argv.map((a) => `\n  ${exact(a)}`).join("") }));
  if (review.url !== undefined) out.push(t("capabilities.detail.url", { url: exact(review.url) }));
  if (review.env.length > 0) out.push(t("capabilities.detail.environment", { names: `\n${review.env.map(([n, v]) => `  ${exact(n)}=${exact(v)}`).join("\n")}` }));
  if (review.cwd !== null) out.push(t("capabilities.detail.folder", { folder: exact(review.cwd) }));
  const { auth } = review;
  if (auth.type !== "none") {
    out.push(t("capabilities.detail.credential", { type: exact(auth.type), name: exact(auth.credentialRef ?? "") }));
    if (auth.name !== undefined) out.push(t("capabilities.detail.header", { name: exact(auth.name) }));
    if (auth.variable !== undefined) out.push(t("capabilities.detail.variable", { name: exact(auth.variable) }));
    if (auth.clientId !== undefined) out.push(t("capabilities.detail.client_id", { id: exact(auth.clientId) }));
    if (auth.scopes?.length) out.push(t("capabilities.detail.scopes", { scopes: auth.scopes.map(exact).join(" ") }));
  }
  if (review.toolCategories.length > 0) out.push(t("capabilities.detail.categories", { categories: review.toolCategories.map(([n, c]) => `${exact(n)}: ${exact(c)}`).join(", ") }));
  if (review.include.length > 0) out.push(t("capabilities.detail.include", { names: review.include.map(exact).join(", ") }));
  if (review.exclude.length > 0) out.push(t("capabilities.detail.exclude", { names: review.exclude.map(exact).join(", ") }));
  if (review.timeoutMs !== null) out.push(t("capabilities.detail.timeout", { ms: String(review.timeoutMs) }));
  return out;
}

export class CapabilityFlows {
  constructor(private readonly d: CapabilityFlowDeps) {}

  private async attempt(what: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (e) {
      const detail = failure(e);
      this.d.log(`capabilities: ${detail}`);
      this.d.ui.warn(t("capabilities.failed", { what, detail }));
    }
    this.d.changed();
  }

  /** After a yes: Capabilities still on, the workspace still trusted for this scope, and the same definition. */
  private async stillHolds(scope: CapScope, same: () => Promise<boolean>): Promise<void> {
    if (!this.d.enabled()) throw new ProtocolError("Conflict", t("capabilities.off.changed"));
    if (scope !== "global" && !this.d.trusted()) throw new ProtocolError("Conflict", t("capabilities.trust.untrusted_workspace"));
    await this.d.sync();
    if (!(await same())) throw new ProtocolError("Conflict", t("capabilities.source_changed"));
  }

  /** A question that must show all of `detail`: in the dialog when it fits, otherwise in a document beside it. */
  private askWhole(title: string, name: string, detail: string, confirm: string): Promise<boolean> {
    return detail.length <= DIALOG_CHARS && detail.split("\n").length <= DIALOG_LINES ? this.d.ui.confirm(title, detail, confirm) : this.d.review(title, name, detail, confirm);
  }

  private async pickServer(alias: unknown, snapshot: CapSnapshot): Promise<CapServer | undefined> {
    if (typeof alias === "string") {
      const server = findServer(snapshot, alias);
      if (!server) this.d.ui.warn(t("capabilities.gone"));
      return server;
    }
    if (snapshot.servers.length === 0) {
      this.d.ui.info(t("capabilities.no_servers"));
      return undefined;
    }
    return this.d.ui.choose(t("capabilities.pick_server"), "", snapshot.servers.map((s) => ({ label: s.alias, description: s.transport, value: s })));
  }

  private async pickDefinition(key: unknown, snapshot: CapSnapshot, kinds: readonly CapDefinition["kind"][]): Promise<CapDefinition | undefined> {
    if (typeof key === "string") {
      const found = findDefinition(snapshot, key);
      if (!found) this.d.ui.warn(t("capabilities.gone"));
      return found;
    }
    const all = snapshot.definitions.filter((x) => kinds.includes(x.kind));
    if (all.length === 0) {
      this.d.ui.info(t("capabilities.no_definitions"));
      return undefined;
    }
    return this.d.ui.choose(t("capabilities.pick_definition"), "", all.map((x) => ({ label: x.name, description: definitionKey(x), value: x })));
  }

  private async destination(title: string, filter: (d: Destination) => boolean = () => true): Promise<Destination | undefined> {
    const all = destinations(this.d).filter(filter);
    if (all.length === 0) {
      this.d.ui.warn(t("capabilities.no_destination"));
      return undefined;
    }
    return this.d.ui.choose(title, t("capabilities.destination"), all.map((x) => ({ label: x.label, value: x })));
  }

  /** The definition of a server as its source file has it now. */
  private async definitionOf(server: CapServer): Promise<{ spec: Json; target: EditTarget; text: string; path: string }> {
    const at = sourceLocation(this.d, server.source);
    if (!at || at.segs.at(-1) !== "mcp.json") throw new ProtocolError("InvalidRequest", t("capabilities.source_unavailable"));
    const target: EditTarget = { scope: at.scope, base: at.base };
    const file = await readMcpFile(target);
    let spec: unknown;
    try {
      const doc = JSON.parse(file.text?.replace(/^\uFEFF/, "") ?? "null") as unknown;
      const servers = isObject(doc) && isObject(doc["servers"]) ? doc["servers"] : {};
      spec = Object.hasOwn(servers, server.id) ? servers[server.id] : undefined;
    } catch {
      spec = undefined;
    }
    if (!isObject(spec)) throw new ProtocolError("Conflict", t("capabilities.source_changed"));
    return { spec, target, text: file.text!, path: file.path };
  }

  /** The trust of a server as the gateway has it now; null when it cannot be asked, which does not stop a file write. */
  private trustOf(id: string): Promise<string | null> {
    return this.d.snapshot().then((s) => trustState(s, id), () => null);
  }

  /**
   * Previews one change of one `mcp.json` and writes it after a yes. A file that changed meanwhile is never overwritten:
   * the person is shown the new state and asked again.
   */
  async write(target: EditTarget, edit: ServerEdit, title: string, impact: string): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const file = await readMcpFile(target);
      const next = editMcpText(file.text, edit);
      if (next === file.text) {
        this.d.ui.info(t("capabilities.nothing_to_change"));
        return false;
      }
      const enabled = this.d.enabled();
      const trust = await this.trustOf(edit.id);
      if (!(await this.d.ui.confirm(title, [enabled ? "" : t("capabilities.off.saved_only"), impact, lineDiff(file.text, next)].filter(Boolean).join("\n\n"), t("capabilities.write")))) return false;
      // What was asked about no longer holds: ask again with what writing means now.
      if (this.d.enabled() !== enabled || (await this.trustOf(edit.id)) !== trust) continue;
      if (target.scope !== "global" && !this.d.trusted()) {
        this.d.ui.warn(t("capabilities.trust.untrusted_workspace"));
        return false;
      }
      try {
        await applyServerEdit(target, edit, file.revision, { isDirty: (path) => this.d.isDirty(path) });
      } catch (e) {
        if (!(e instanceof ProtocolError) || e.code !== "Conflict") throw e;
        const why = this.d.isDirty(file.path) ? t("capabilities.conflict.dirty") : t("capabilities.conflict.body");
        if (!(await this.d.ui.confirm(t("capabilities.conflict.title"), why, t("capabilities.conflict.review")))) return false;
        continue;
      }
      await this.d.sync();
      return true;
    }
    this.d.ui.warn(t("capabilities.conflict.gave_up"));
    return false;
  }

  trust(alias: unknown, trust: boolean): Promise<void> {
    return this.attempt(trust ? t("capabilities.action.trust") : t("capabilities.action.revoke"), async () => {
      await this.d.sync();
      const server = await this.pickServer(alias, await this.d.snapshot());
      if (!server) return;
      if (trust && server.scope !== "global" && !this.d.trusted()) return this.d.ui.warn(t("capabilities.trust.untrusted_workspace"));
      if (server.digest === "") return this.d.ui.warn(t("capabilities.trust.invalid"));
      // Revoking must work even when the definition cannot be read; trusting shows all of what the gateway would run.
      if (trust && !server.review) return this.d.ui.warn(t("capabilities.trust.cannot_show"));
      const lines = trust ? describeReview(server.review!) : [t("capabilities.detail.target", { target: server.target })];
      // A stored credential is bound to the origin or command, so a changed definition may still receive it: say so.
      if (trust && server.auth.type !== "none" && this.d.credentials.saved().includes(server.alias)) lines.push(t("capabilities.trust.credential_reused"));
      const detail = [...lines, t("capabilities.detail.source", { scope: scopeWord(server.source.scope), path: server.source.path, pointer: server.source.pointer }), t("capabilities.detail.digest", { digest: server.digest }), trust ? t("capabilities.trust.consequence") : t("capabilities.revoke.consequence")].join("\n");
      const yes = await this.askWhole(trust ? t("capabilities.trust.title", { name: server.alias }) : t("capabilities.revoke.title", { name: server.alias }), `${server.alias}.txt`, detail, trust ? t("capabilities.trust.confirm") : t("capabilities.revoke.confirm"));
      if (!yes) return;
      if (trust) await this.stillHolds(server.scope, async () => findServer(await this.d.snapshot(), server.alias)?.digest === server.digest);
      await this.d.request("capabilities.trust", { alias: server.alias, digest: server.digest, trust });
    });
  }

  trustDefinition(key: unknown, trust: boolean): Promise<void> {
    return this.attempt(trust ? t("capabilities.action.trust") : t("capabilities.action.revoke"), async () => {
      await this.d.sync();
      const def = await this.pickDefinition(key, await this.d.snapshot(), ["tool", "workflow"]);
      if (!def) return;
      if (def.exposed === undefined || def.digest === "") return this.d.ui.warn(t("capabilities.trust.invalid"));
      if (trust && def.scope !== "global" && !this.d.trusted()) return this.d.ui.warn(t("capabilities.trust.untrusted_workspace"));
      // What the gateway digested, not the file as it reads now.
      if (trust && def.review === undefined) return this.d.ui.warn(t("capabilities.trust.cannot_show"));
      const detail = [
        t("capabilities.detail.source", { scope: scopeWord(def.source.scope), path: def.source.path, pointer: def.source.pointer }),
        t("capabilities.detail.digest", { digest: def.digest }),
        trust ? visible(def.review!) : "",
        trust ? t("capabilities.trust.consequence_definition") : t("capabilities.revoke.consequence"),
      ].filter(Boolean).join("\n");
      if (!(await this.askWhole(trust ? t("capabilities.trust.title", { name: def.exposed }) : t("capabilities.revoke.title", { name: def.exposed }), `${def.exposed}.txt`, detail, trust ? t("capabilities.trust.confirm") : t("capabilities.revoke.confirm")))) return;
      // What was shown is what gets trusted: the file may have changed while the question was open.
      if (trust) await this.stillHolds(def.scope, async () => findDefinition(await this.d.snapshot(), definitionKey(def))?.digest === def.digest);
      await this.d.request("capabilities.trust", { alias: def.exposed, digest: def.digest, trust });
    });
  }

  connection(alias: unknown, action: ServerAction): Promise<void> {
    return this.attempt(t("capabilities.action.connection"), async () => {
      const server = await this.pickServer(alias, await this.d.snapshot());
      if (!server) return;
      if (action !== "disconnect" && server.trust !== "trusted") return this.d.ui.warn(t("capabilities.connect.not_trusted", { name: server.alias }));
      if (action === "connect" && !(await this.d.ui.confirm(t("capabilities.connect.title", { name: server.alias }), t("capabilities.connect.detail", { target: server.target }), t("capabilities.connect.confirm")))) return;
      if (action === "disconnect" && !(await this.d.ui.confirm(t("capabilities.disconnect.title", { name: server.alias }), t("capabilities.disconnect.detail"), t("capabilities.disconnect.confirm")))) return;
      await this.d.request(`capabilities.${action}`, { alias: server.alias });
    });
  }

  private async askId(target: EditTarget, initial: string): Promise<string | undefined> {
    const file = await readMcpFile(target);
    const taken = (id: string): boolean => {
      try {
        const doc = JSON.parse(file.text?.replace(/^\uFEFF/, "") ?? "{}") as unknown;
        return isObject(doc) && isObject(doc["servers"]) && Object.hasOwn(doc["servers"], id);
      } catch {
        return false;
      }
    };
    return this.d.ui.input({ title: t("capabilities.add.id_title"), prompt: t("capabilities.add.id_prompt"), value: initial, validate: (v) => (!SERVER_ID.test(v) ? t("capabilities.add.id_invalid") : taken(v) ? t("capabilities.add.id_taken") : undefined) });
  }

  edit(alias: unknown): Promise<void> {
    return this.attempt(t("capabilities.action.edit"), async () => {
      const server = await this.pickServer(alias, await this.d.snapshot());
      if (server && !this.d.editServer(server)) this.d.ui.warn(t("capabilities.source_unavailable"));
    });
  }

  change(alias: unknown, kind: ServerWrite): Promise<void> {
    return this.attempt(t("capabilities.action.edit"), async () => {
      const server = await this.pickServer(alias, await this.d.snapshot());
      if (!server) return;
      const { spec, target } = await this.definitionOf(server);
      const { id } = server;
      if (kind === "override") {
        const where = await this.destination(t("capabilities.override.pick", { name: id }), (x) => RANK[x.target.scope] > RANK[target.scope]);
        if (!where) return;
        await this.write(where.target, { kind: "upsert", id, server: spec }, t("capabilities.override.title", { name: id, destination: where.label }), t("capabilities.override.impact"));
        return;
      }
      if (kind === "disable") {
        const where = await this.destination(t("capabilities.disable.pick", { name: id }), (x) => RANK[x.target.scope] >= RANK[target.scope] && (x.target.scope !== target.scope || x.target.base === target.base));
        if (!where) return;
        await this.write(where.target, { kind: "disable", id }, t("capabilities.disable.title", { name: id, destination: where.label }), t("capabilities.disable.impact"));
        return;
      }
      if (kind === "enable") {
        await this.write(target, { kind: "enable", id }, t("capabilities.enable.title", { name: id }), t("capabilities.enable.impact"));
        return;
      }
      const below = server.shadowed.length > 0 ? t("capabilities.remove.reveals", { sources: server.shadowed.map((s) => `${s.scope}: ${s.path}`).join(", ") }) : t("capabilities.remove.impact");
      await this.write(target, { kind: "remove", id }, t("capabilities.remove.title", { name: id }), below);
    });
  }

  private async pickRoot(): Promise<DiscoveryRoot | undefined> {
    const local = this.d.roots().filter((r) => r.path !== null);
    if (local.length === 0) {
      this.d.ui.info(t("capabilities.import.no_folder"));
      return undefined;
    }
    return local.length === 1 ? local[0] : this.d.ui.choose(t("capabilities.import.pick_root"), "", local.map((r) => ({ label: r.name, value: r })));
  }

  import(): Promise<void> {
    return this.attempt(t("capabilities.action.import"), async () => {
      const root = await this.pickRoot();
      if (!root?.path) return;
      const preview = await previewImport(root.path);
      for (const p of preview.problems) this.d.ui.warn(plain(p.message, 200));
      if (preview.entries.length === 0) return this.d.ui.info(t("capabilities.import.nothing"));
      const entry = await this.d.ui.choose(t("capabilities.import.title"), t("capabilities.import.pick"), preview.entries.map((e) => ({
        label: plain(e.name, 80),
        description: e.source,
        detail: [e.server ? "" : t("capabilities.import.cannot"), e.secrets.length > 0 ? t("capabilities.import.secrets", { fields: plain(e.secrets.join(", "), 200) }) : "", e.unsupported.length > 0 ? t("capabilities.import.unsupported", { fields: plain(e.unsupported.join(", "), 200) }) : ""].filter(Boolean).join(" · "),
        ...(e.server ? { value: e } : {}),
      })));
      if (!entry?.server) return;
      const where = await this.destination(t("capabilities.import.title"));
      if (!where) return;
      const id = await this.askId(where.target, entry.id);
      if (id === undefined) return;
      const omitted = entry.secrets.length > 0 ? t("capabilities.import.secrets", { fields: plain(entry.secrets.join(", "), 200) }) : "";
      await this.write(where.target, { kind: "upsert", id, server: entry.server }, t("capabilities.add.confirm_title", { name: id, destination: where.label }), [t("capabilities.import.impact"), omitted].filter(Boolean).join("\n"));
    });
  }

  /** The credential reference of a server, read from its own definition (the gateway never says it). */
  private async credentialOf(alias: unknown): Promise<{ server: CapServer; ref: string } | undefined> {
    const server = await this.pickServer(alias, await this.d.snapshot());
    if (!server) return undefined;
    const { spec } = await this.definitionOf(server);
    const auth = isObject(spec["auth"]) ? spec["auth"] : {};
    const ref = auth["credentialRef"];
    if (typeof ref !== "string" || !CREDENTIAL_REF.test(ref)) {
      this.d.ui.info(t("capabilities.credential.none_needed", { name: server.alias }));
      return undefined;
    }
    return { server, ref };
  }

  setCredential(alias: unknown): Promise<void> {
    return this.attempt(t("capabilities.action.credential"), async () => {
      await this.d.sync();
      const found = await this.credentialOf(alias);
      if (!found) return;
      const { server, ref } = found;
      if (server.auth.type === "oauth") return this.d.ui.info(t("capabilities.credential.use_authorize", { name: server.alias }));
      const secret = await this.d.ui.input({ title: t("capabilities.credential.title", { name: server.alias }), prompt: t("capabilities.credential.prompt", { target: server.target }), password: true, validate: (v) => (v.trim() === "" ? t("capabilities.add.required") : undefined) });
      if (secret === undefined) return;
      const delivery = await this.d.credentials.set(server, ref, secret);
      this.d.ui.info(delivery === "delivered" ? t("capabilities.credential.sent", { name: server.alias }) : t("capabilities.credential.saved", { name: server.alias }));
    });
  }

  clearCredential(alias: unknown): Promise<void> {
    return this.attempt(t("capabilities.action.credential"), async () => {
      const found = await this.credentialOf(alias);
      if (!found) return;
      if (!(await this.d.ui.confirm(t("capabilities.credential.clear_title", { name: found.server.alias }), t("capabilities.credential.clear_detail"), t("capabilities.credential.clear_confirm")))) return;
      await this.d.credentials.clear(found.server.alias, found.ref);
    });
  }

  authorize(alias: unknown): Promise<void> {
    return this.attempt(t("capabilities.action.authorize"), async () => {
      const server = await this.pickServer(alias, await this.d.snapshot());
      if (!server) return;
      if (server.auth.type !== "oauth") return this.d.ui.info(t("capabilities.credential.none_needed", { name: server.alias }));
      if (server.trust !== "trusted") return this.d.ui.warn(t("capabilities.connect.not_trusted", { name: server.alias }));
      if (!(await this.d.ui.confirm(t("capabilities.oauth.title", { name: server.alias }), t("capabilities.oauth.detail", { target: server.target }), t("capabilities.oauth.confirm")))) return;
      const begun = await this.d.request("capabilities.oauth.begin", { alias: server.alias, redirectUri: OAUTH_REDIRECT_URI });
      const url = isObject(begun) && typeof begun["url"] === "string" ? begun["url"] : "";
      const state = isObject(begun) && typeof begun["state"] === "string" ? begun["state"] : "";
      const issuer = isObject(begun) && typeof begun["issuer"] === "string" ? begun["issuer"] : "";
      if (!isSecureUrl(url)) throw new ProtocolError("InvalidRequest", t("capabilities.oauth.bad_url"));
      if (!SECURE_URL.test(issuer)) throw new ProtocolError("InvalidRequest", t("capabilities.oauth.no_issuer"));
      // Who will be asked for the sign-in is said before anything opens.
      if (!(await this.d.ui.confirm(t("capabilities.oauth.issuer_title", { name: server.alias }), t("capabilities.oauth.issuer_detail", { issuer: exact(issuer), address: exact(new URL(url).origin) }), t("capabilities.oauth.open")))) return;
      if (!(await this.d.openExternal(url))) return;
      const redirected = await this.d.ui.input({ title: t("capabilities.oauth.paste_title"), prompt: t("capabilities.oauth.paste_prompt"), password: true, validate: (v) => (redirectParams(v)?.state === state ? undefined : t("capabilities.oauth.paste_invalid")) });
      const params = redirected === undefined ? undefined : redirectParams(redirected);
      if (!params || params.state !== state) return;
      this.d.credentials.expectTokens(server);
      const done = await this.d.request("capabilities.oauth.complete", { ...params });
      if (!isObject(done) || typeof done["credentialRef"] !== "string") throw new ProtocolError("InvalidRequest", t("capabilities.oauth.no_tokens"));
      await this.d.credentials.setTokens(server, done["credentialRef"], done["tokens"]);
      this.d.ui.info(t("capabilities.oauth.done", { name: server.alias }));
    });
  }

  /** Revokes the authorization at the server's issuer and forgets the tokens here. */
  signOut(alias: unknown): Promise<void> {
    return this.attempt(t("capabilities.action.authorize"), async () => {
      const found = await this.credentialOf(alias);
      if (!found) return;
      const { server, ref } = found;
      // The key of another kind of server is not a sign-in: it is only removed by its own command.
      if (server.auth.type !== "oauth") return this.d.ui.info(t("capabilities.oauth.not_used", { name: server.alias }));
      if (!(await this.d.ui.confirm(t("capabilities.oauth.signout_title", { name: server.alias }), t("capabilities.oauth.signout_detail"), t("capabilities.oauth.signout_confirm")))) return;
      let revoked: unknown;
      try {
        revoked = await this.d.request("capabilities.oauth.revoke", { alias: server.alias });
      } finally {
        await this.d.credentials.clear(server.alias, ref);
      }
      if (isObject(revoked) && revoked["revoked"] === false) this.d.ui.warn(t("capabilities.oauth.not_revoked", { name: server.alias }));
    });
  }

  openSource(alias: unknown): Promise<void> {
    return this.attempt(t("capabilities.action.open"), async () => {
      const server = await this.pickServer(alias, await this.d.snapshot());
      if (server) await this.open(server.source);
    });
  }

  openDefinition(key: unknown): Promise<void> {
    return this.attempt(t("capabilities.action.open"), async () => {
      const def = await this.pickDefinition(key, await this.d.snapshot(), ["rule", "prompt", "agent", "tool", "workflow", "profile", "bundle", "plugin"]);
      if (def) await this.open(def.source);
    });
  }

  private async open(source: CapSource): Promise<void> {
    const at = sourceLocation(this.d, source);
    const read = at ? await readContained(await fsp.realpath(at.base), at.segs) : undefined;
    if (!at || read?.kind !== "ok") return this.d.ui.warn(t("capabilities.source_unavailable"));
    await this.d.openFile([at.base, ...at.segs].join("/"), source.pointer ? pointerOffset(read.text, source.pointer) : 0);
  }

  /** What a profile would leave of the tools known now: a filter, never a grant. */
  private async profileEffect(snapshot: CapSnapshot, name: string): Promise<string> {
    const unknown = t("capabilities.profile.effect_unknown");
    // The gateway keeps what every same-named profile and every default profile keeps; one file cannot tell that.
    const defs = snapshot.definitions.filter((x) => x.kind === "profile" && x.name === name);
    if (defs.length !== 1 || (await this.mayHaveDefaultProfile())) return unknown;
    const at = sourceLocation(this.d, defs[0]!.source);
    const read = at ? await readContained(await fsp.realpath(at.base), at.segs) : undefined;
    if (read?.kind !== "ok") return unknown;
    let doc: unknown;
    try {
      doc = JSON.parse(read.text);
    } catch {
      return unknown;
    }
    const selectors = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);
    if (!isObject(doc)) return unknown;
    const include = selectors(doc["include"]);
    const exclude = selectors(doc["exclude"]);
    const matches = (all: string[], name: string): boolean => all.some((s) => (s.endsWith("*") ? name.startsWith(s.slice(0, -1)) : s === name));
    const listed = await readTools((m, p) => this.d.request(m, p));
    if (!listed || listed.partial) return unknown;
    const known = listed.tools.map((x) => x.exposed);
    const kept = known.filter((n) => FIXED_TOOLS.has(n) || (matches(include, n) && !matches(exclude, n)));
    return t("capabilities.profile.effect", { kept: String(kept.length), total: String(known.length), names: plain(kept.slice(0, 40).join(", "), 600) });
  }

  /** Whether a `capabilities.json` names a default profile, or cannot be read to rule that out. */
  private async mayHaveDefaultProfile(): Promise<boolean> {
    const global = this.d.globalDir().dir;
    const files: [string, string[]][] = global === undefined ? [] : [[global, ["capabilities.json"]]];
    for (const root of this.d.roots()) {
      if (root.path !== null) for (const { dir } of PROJECT_LAYOUT) files.push([root.path, [dir, "capabilities.json"]]);
    }
    for (const [base, segs] of files) {
      let real: string;
      try {
        real = await fsp.realpath(base);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        return true;
      }
      const read = await readContained(real, segs);
      if (read.kind === "missing") continue;
      if (read.kind !== "ok") return true;
      try {
        const doc: unknown = JSON.parse(read.text);
        if (!isObject(doc)) return true;
        const settings = doc["settings"] ?? {};
        if (!isObject(settings) || Object.hasOwn(settings, "defaultProfile")) return true;
      } catch {
        return true;
      }
    }
    return false;
  }

  /** The workspace default, or the choice of one caller; a choice only narrows and lasts while the gateway runs. */
  selectProfile(target?: unknown): Promise<void> {
    return this.attempt(t("capabilities.action.profile"), async () => {
      await this.d.sync();
      const snapshot = await this.d.snapshot();
      const { active, available, byPrincipal, principals } = snapshot.profile;
      const callers = [...new Set([...principals, ...Object.keys(byPrincipal)])];
      let principal: string | undefined;
      // A row of the page names its own target; without one the person picks.
      if (typeof target === "string") {
        if (target !== "default") {
          principal = callers.find((id) => callerKey(id) === target);
          if (principal === undefined) return this.d.ui.warn(t("capabilities.gone"));
        }
      } else if (callers.length > 0) {
        const who = await this.d.ui.choose<{ principal?: string }>(t("capabilities.profile.title"), t("capabilities.profile.pick_caller"), [
          { label: t("capabilities.profile.workspace_default"), description: active ?? t("capabilities.profile.none"), value: {} },
          ...callers.map((id) => ({ label: plain(id, 100), description: byPrincipal[id] ?? t("capabilities.profile.follows_default"), value: { principal: id } })),
        ]);
        if (!who) return;
        principal = who.principal;
      }
      const current = principal === undefined ? active : byPrincipal[principal];
      const chosen = await this.d.ui.choose<{ name: string | null }>(t("capabilities.profile.title"), "", [
        { label: principal === undefined ? t("capabilities.profile.none") : t("capabilities.profile.follows_default"), value: { name: null }, selected: current === undefined },
        ...available.map((name) => ({ label: name, value: { name }, selected: name === current })),
      ]);
      if (!chosen) return;
      const effect = chosen.name !== null ? await this.profileEffect(snapshot, chosen.name)
        : principal === undefined ? t("capabilities.profile.none_effect")
          : [t("capabilities.profile.follows_default_effect"), ...(active === undefined ? [t("capabilities.profile.none_effect")] : [t("capabilities.profile.follows_named", { name: active }), await this.profileEffect(snapshot, active)])].join("\n");
      const who = principal === undefined ? "" : t("capabilities.profile.for_caller", { caller: plain(principal, 100) });
      if (!(await this.d.ui.confirm(chosen.name === null ? t("capabilities.profile.clear_title") : t("capabilities.profile.use_title", { name: chosen.name }), [who, effect, t("capabilities.profile.never_grants")].filter(Boolean).join("\n\n"), t("capabilities.profile.confirm")))) return;
      // The gateway may have restarted or changed while the questions were open: what was shown must still hold.
      await this.d.sync();
      const fresh = await this.d.snapshot();
      const now = fresh.profile;
      const gone = principal !== undefined && !now.principals.includes(principal) && !Object.hasOwn(now.byPrincipal, principal);
      const moved = (principal === undefined ? now.active : now.byPrincipal[principal]) !== current || (principal !== undefined && chosen.name === null && now.active !== active);
      // The profile the question described: the chosen one, or the one a caller goes back to following.
      const shown = chosen.name ?? (principal === undefined ? undefined : active);
      const edited = shown !== undefined && profileDigests(fresh, shown) !== profileDigests(snapshot, shown);
      if (gone || moved || edited || (chosen.name !== null && !now.available.includes(chosen.name))) return this.d.ui.warn(t("capabilities.profile.stale"));
      await this.d.request("capabilities.profile.set", { name: chosen.name, ...(principal !== undefined ? { principal } : {}) });
      await this.d.sync(); // the context of this window follows the profile
    });
  }

  /** Disables a server for this window only, or takes that back; no file and no trust changes. */
  session(alias: unknown, disabled: boolean): Promise<void> {
    return this.attempt(t("capabilities.action.session"), async () => {
      const server = await this.pickServer(alias, await this.d.snapshot());
      if (!server) return;
      const yes = disabled
        ? await this.d.ui.confirm(t("capabilities.session.disable_title", { name: server.alias }), t("capabilities.session.disable_detail"), t("capabilities.session.disable_confirm"))
        : await this.d.ui.confirm(t("capabilities.session.enable_title", { name: server.alias }), t("capabilities.session.enable_detail"), t("capabilities.session.enable_confirm"));
      if (yes) await this.d.request("capabilities.session.set", { alias: server.alias, disabled });
    });
  }

  private lockTarget(scope: ConfigScope, folder: string | undefined): EditTarget | undefined {
    const base = scope === "global" ? this.d.globalDir().dir : this.d.roots().find((r) => r.path !== null && r.path === folder)?.path;
    return base === null || base === undefined ? undefined : { scope, base };
  }

  /** Pins the server's definition in its lockfile, as the gateway says it, after showing the change. */
  lock(alias: unknown): Promise<void> {
    return this.attempt(t("capabilities.action.lock"), async () => {
      await this.d.sync();
      const server = await this.pickServer(alias, await this.d.snapshot());
      if (!server) return;
      const answer = await this.d.request("capabilities.lock", { alias: server.alias });
      if (!isObject(answer)) throw new ProtocolError("Internal", t("common.request_failed"));
      const { scope, root, path, key, entry } = answer;
      // The file named is this server's own folder's, or the answer is about another one.
      if (scope !== "global" && typeof root === "number" && root !== server.source.root) throw new ProtocolError("Conflict", t("capabilities.source_changed"));
      // The answer names the file and the entry; neither may be anything but this server's lockfile and entry.
      if (typeof scope !== "string" || !isConfigScope(scope) || typeof path !== "string" || LOCK_PATHS[path] !== scope || key !== `mcpServer:${server.id}` || !isObject(entry) || entry["definitionDigest"] !== server.digest) throw new ProtocolError("Conflict", t("capabilities.source_changed"));
      if (scope !== "global" && !this.d.trusted()) return this.d.ui.warn(t("capabilities.trust.untrusted_workspace"));
      const target = this.lockTarget(scope, server.source.folder);
      if (!target) return this.d.ui.warn(t("capabilities.no_destination"));
      const plan = await planLock(target, (entries) => { entries[key] = entry; });
      if (plan.change === "same") return this.d.ui.info(t("capabilities.lock.already", { name: server.alias }));
      const detail = [t("capabilities.lock.impact", { path }), lineDiff(plan.before, plan.after)].join("\n\n");
      // Prose and a diff, so not named `.json`: the editor would report it as a broken lockfile.
      if (!(await this.askWhole(t("capabilities.lock.title", { name: server.alias }), "capabilities.lock.txt", detail, t("capabilities.write")))) return;
      await this.stillHolds(scope, async () => {
        const now = findServer(await this.d.snapshot(), server.alias);
        return now?.digest === server.digest && now.trust === server.trust;
      });
      await writeLock(target, plan, { isDirty: (p) => this.d.isDirty(p) });
      await this.d.sync();
    });
  }

  catalog(): Promise<void> {
    return this.attempt(t("capabilities.action.catalog"), async () => {
      const search = await this.d.ui.input({ title: t("capabilities.catalog.title"), prompt: t("capabilities.catalog.prompt"), validate: (v) => (v.trim() === "" || v.length > 100 ? t("capabilities.add.required") : undefined) });
      if (search === undefined) return;
      const find = this.d.search ?? searchRegistry;
      let cursor: string | undefined;
      let entry: RegistryEntry | undefined;
      for (;;) {
        const page = await find(search.trim(), cursor);
        if (page.entries.length === 0) return this.d.ui.info(t("capabilities.catalog.nothing"));
        const picked: { entry?: RegistryEntry; more?: string } | undefined = await this.d.ui.choose<{ entry?: RegistryEntry; more?: string }>(t("capabilities.catalog.title"), t("capabilities.catalog.pick"), [
          ...page.entries.map((e) => ({ label: e.title, description: `${e.name} ${e.version}`, detail: e.server ? e.description : t("capabilities.catalog.cannot"), ...(e.server ? { value: { entry: e } } : {}) })),
          ...(page.nextCursor !== undefined ? [{ label: t("capabilities.catalog.more"), value: { more: page.nextCursor } }] : []),
        ]);
        if (picked?.more === undefined) {
          entry = picked?.entry;
          break;
        }
        cursor = picked.more;
      }
      if (!entry?.server) return;
      const where = await this.destination(t("capabilities.catalog.title"));
      if (!where) return;
      const id = await this.askId(where.target, entry.id);
      if (id === undefined) return;
      // The registry's suggestion for the credential reference follows the id the person chose.
      const auth = isObject(entry.server["auth"]) ? { auth: { ...entry.server["auth"], credentialRef: id } } : {};
      const impact = [t("capabilities.import.impact"), entry.notes.length > 0 ? t("capabilities.catalog.notes", { notes: plain(entry.notes.join(", "), 300) }) : ""].filter(Boolean).join("\n");
      await this.write(where.target, { kind: "upsert", id, server: { ...entry.server, ...auth } }, t("capabilities.add.confirm_title", { name: id, destination: where.label }), impact);
    });
  }

  private async bundleText(key: unknown): Promise<{ text: string; name: string } | undefined> {
    if (key !== null) {
      const def = await this.pickDefinition(key, await this.d.snapshot(), ["bundle"]);
      if (!def) return undefined;
      const at = sourceLocation(this.d, def.source);
      const read = at ? await readContained(await fsp.realpath(at.base), at.segs) : undefined;
      if (def.state === "invalid" || read?.kind !== "ok") {
        this.d.ui.warn(t("capabilities.source_unavailable"));
        return undefined;
      }
      return { text: read.text, name: def.name };
    }
    const path = await this.d.pickBundleFile();
    if (path === undefined) return undefined;
    if ((await fsp.stat(path)).size > 64 * 1024) throw new ProtocolError("InvalidRequest", t("capabilities.bundle.too_large"));
    const name = basename(path, ".json").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 48);
    return { text: await fsp.readFile(path, "utf8"), name: name || "bundle" };
  }

  /** Everything a bundle would write, whole: each file's content and each server's definition. */
  private preview(plan: BundlePlan): string {
    const word = { new: t("capabilities.bundle.new"), replace: t("capabilities.bundle.replace"), same: t("capabilities.bundle.same") };
    const { bundle } = plan;
    return [
      bundle.description,
      t("capabilities.bundle.identity", { version: bundle.version, license: bundle.license }),
      t("capabilities.detail.digest", { digest: bundle.digest }),
      ...(bundle.requires.length > 0 ? [t("capabilities.bundle.requires", { list: bundle.requires.join(", ") })] : []),
      t("capabilities.bundle.impact"),
      ...plan.writes.map((w) => `\n=== ${word[w.change]}: ${w.relative} ===\n${visible(w.after)}`),
      ...Object.entries(bundle.servers).map(([id, spec]) => `\n=== ${id} ===\n${visible(JSON.stringify(spec, null, 2))}`),
    ].join("\n");
  }

  /** `key` names a discovered bundle; null opens a file the person chooses. */
  bundle(key: unknown): Promise<void> {
    return this.attempt(t("capabilities.action.bundle"), async () => {
      const source = await this.bundleText(key);
      if (source === undefined) return;
      const bundle = parseBundle(source.text, source.name);
      const where = await this.destination(t("capabilities.bundle.title"));
      if (!where) return;
      const plan = await planBundle(bundle, where.target);
      if (plan.writes.every((w) => w.change === "same")) return this.d.ui.info(t("capabilities.nothing_to_change"));
      const servers = Object.keys(bundle.servers);
      // The lockfile records what the gateway resolves, so it must be reachable before anything is written.
      if (servers.length > 0) await this.d.snapshot();
      for (let attempt = 0; ; attempt++) {
        if (attempt === 3) return this.d.ui.warn(t("capabilities.conflict.gave_up"));
        const enabled = this.d.enabled();
        // While off the gateway resolves no server, so none gets a lock pin.
        const off = enabled ? [] : [t("capabilities.off.saved_only"), ...(servers.length > 0 ? [t("capabilities.bundle.unpinned")] : [])];
        if (!(await this.d.review(t("capabilities.bundle.confirm_title", { destination: where.label }), "bundle.txt", [...off, this.preview(plan)].join("\n\n"), t("capabilities.bundle.apply")))) return;
        if (where.target.scope !== "global" && !this.d.trusted()) throw new ProtocolError("Conflict", t("capabilities.trust.untrusted_workspace"));
        if (this.d.enabled() === enabled) break;
      }
      await applyBundle(plan, {
        isDirty: (path) => this.d.isDirty(path),
        lockDigests: async () => {
          await this.d.sync();
          const scope = where.target.scope;
          return new Map((await this.d.snapshot()).servers.flatMap((s) => (s.scope === scope && s.digest !== "" && servers.includes(s.id) ? [[s.id, s.digest] as const] : [])));
        },
      });
      await this.d.sync();
      this.d.ui.info(t("capabilities.bundle.done"));
    });
  }

  /** The bundles recorded in the lockfiles that can be written now. */
  private async installedBundles(): Promise<{ bundle: CapBundle; target: EditTarget }[]> {
    const out: { bundle: CapBundle; target: EditTarget }[] = [];
    for (const { target } of destinations(this.d)) {
      const root = this.d.roots().find((r) => r.path === target.base)?.index;
      const path = Object.keys(LOCK_PATHS).find((p) => LOCK_PATHS[p] === target.scope)!;
      const base = await fsp.realpath(target.base).catch(() => undefined);
      const read = base === undefined ? undefined : await readContained(base, path.split("/"));
      if (read?.kind !== "ok") continue;
      for (const bundle of parseInstalledBundles([{ path, content: read.text, ...(target.scope !== "global" && root !== undefined ? { root, folder: target.base } : {}) }])) out.push({ bundle, target });
    }
    return out;
  }

  /** `key` names an installed bundle (see `bundleKey`). */
  removeBundle(key: unknown): Promise<void> {
    return this.attempt(t("capabilities.action.bundle"), async () => {
      const all = await this.installedBundles();
      let found = typeof key === "string" ? all.find((x) => bundleKey(x.bundle) === key) : undefined;
      if (typeof key !== "string") {
        if (all.length === 0) return this.d.ui.info(t("capabilities.bundle.none_installed"));
        found = await this.d.ui.choose(t("capabilities.bundle.remove_pick"), "", all.map((x) => ({ label: x.bundle.name, description: scopeName(x.target.scope), value: x })));
        if (!found) return;
      }
      if (!found) return this.d.ui.warn(t("capabilities.gone"));
      const plan = await planRemoval(found.bundle, found.target);
      const detail = [
        t("capabilities.bundle.remove_impact"),
        ...plan.remove.map((x) => t("capabilities.bundle.deletes", { path: x.relative })),
        ...plan.keep.map((path) => t("capabilities.bundle.keeps", { path })),
        ...plan.shared.map((path) => t("capabilities.bundle.shared", { path })),
      ].join("\n");
      if (!(await this.askWhole(t("capabilities.bundle.remove_title", { name: plan.name }), `${plan.name}.txt`, detail, t("capabilities.bundle.remove_confirm")))) return;
      if (found.target.scope !== "global" && !this.d.trusted()) throw new ProtocolError("Conflict", t("capabilities.trust.untrusted_workspace"));
      await removeBundle(plan, { isDirty: (path) => this.d.isDirty(path) });
      await this.d.sync();
    });
  }
}

/** `code`, `state` and `iss` (when the issuer sends it) of a pasted redirect address, or undefined. */
export function redirectParams(input: string): { state: string; code: string; iss?: string } | undefined {
  try {
    const q = new URL(input.trim()).searchParams;
    const state = q.get("state");
    const code = q.get("code");
    const iss = q.get("iss");
    return state && code && state.length <= 512 && code.length <= 2048 && (iss === null || iss.length <= 2048) ? { state, code, ...(iss !== null ? { iss } : {}) } : undefined;
  } catch {
    return undefined;
  }
}
