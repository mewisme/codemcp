// Adding a server to an `mcp.json`, or changing how an existing one is reached. Saving writes that file only: it never trusts,
// connects, runs or authorizes anything. No vscode import.
import { realpath } from "node:fs/promises";
import { ProtocolError } from "@codemcp/protocol";
import { t } from "../../../i18n.js";
import type { DiscoveryRoot } from "../../../workspace/capabilities/discovery.js";
import { applyServerEdit, editMcpText, readMcpFile, type EditTarget, type McpFile } from "../../../workspace/capabilities/edit.js";
import { PROJECT_LAYOUT, type ConfigScope, type GlobalDir } from "../../../workspace/capabilities/layout.js";
import { readContained } from "../../../workspace/capabilities/read.js";
import { isSecretEnv, secretArgs, urlHasSecret } from "../../../workspace/capabilities/secrets.js";
import { destinations, isSecureUrl, lineDiff } from "../../capability-flows.js";
import { isObject, LOCK_PATHS, parseLocks, SERVER_ID, trustState, type CapServer, type CapSnapshot } from "../../capabilities-model.js";
import { CREDENTIAL_REF } from "../../capability-credentials.js";
import type { EditorAdapter, Loaded, Outcome } from "../adapter.js";
import type { EditorTarget } from "../protocol.js";
import type { McpAuth, McpServerDraft, McpServerView, McpTransport } from "./mcp-server-types.js";

export type McpRoot = DiscoveryRoot & { uri: string };

export interface McpServerDeps {
  trusted(): boolean;
  /** `codemcp.capabilities.enabled`; off, the file is still written but the server is not loaded. */
  enabled(): boolean;
  roots(): McpRoot[];
  globalDir(): GlobalDir;
  isDirty(path: string): boolean;
  /** What the gateway lists now; rejects when it cannot be asked. */
  snapshot(): Promise<CapSnapshot>;
  /** Sends the definition files to the gateway now. */
  sync(): Promise<void>;
  /** Shows the server just written, once the gateway knows it, and answers the alias it is listed under. */
  select(written: { id: string; scope: ConfigScope; /** Directory of the folder written to; undefined for a global server. */ folder: string | undefined }): Promise<string | undefined>;
  changed(): void;
  log(line: string): void;
  /** Calls `listener` when a definition file or the workspace folders changed. */
  watch?(listener: () => void): { dispose(): void };
}

/** The editor target of a server's own definition; the definition must come from an `mcp.json`. */
export function mcpServerTarget(server: Pick<CapServer, "id" | "source">, roots: readonly McpRoot[]): EditorTarget | undefined {
  const { scope, path, folder } = server.source;
  if (path.split("/").at(-1) !== "mcp.json") return undefined;
  if (scope === "global") return { id: server.id, scope };
  // By folder, not index: a server listed before a folder change must not open another project's file.
  const uri = roots.find((r) => r.path !== null && r.path === folder)?.uri;
  return uri === undefined ? undefined : { id: server.id, scope, root: uri };
}

const destinationKey = (scope: string, root: string | undefined): string => (scope === "global" ? scope : `${scope}|${root ?? ""}`);

interface Destination { key: string; label: string; file: string; target: EditTarget }

const KEYS = ["destination", "id", "transport", "url", "command", "args", "auth", "authName", "credentialRef"];
const AUTHS: Record<McpTransport, readonly McpAuth[]> = { stdio: ["none", "env"], streamableHttp: ["none", "bearer", "header", "oauth"] };
/** The gateway's rules for these names (`capability-config` `env_name` and `header_name`). */
const VARIABLE_NAME = /^[A-Za-z_()][A-Za-z0-9_()]{0,127}$/;
const HEADER_NAME = /^(?!mcp-|(?:host|content-length|content-type|transfer-encoding|connection|accept|origin|cookie)$)[a-z0-9_-]{1,64}$/i;
/** The gateway's limit (`capability-config` `MAX_ARGS`); a longer list may still be opened, to be shortened. */
const MAX_ARGS = 64;
const MAX_DRAFT_ARGS = 1024;

const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
/** A secret named in a value, including credentials in front of the host of an address that does not parse yet. */
const urlHoldsSecret = (url: string): boolean => urlHasSecret(url) || /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(url.trim());
// An empty row after a `--token` flag is a row being typed, not a value.
const argsHoldSecret = (args: readonly string[]): boolean => secretArgs(args).some((i) => args[i] !== "");

function decode(raw: unknown): McpServerDraft | undefined {
  if (!isObject(raw) || Object.keys(raw).length !== KEYS.length || !KEYS.every((k) => Object.hasOwn(raw, k))) return undefined;
  const { destination, id, transport, url, command, args, auth, authName, credentialRef } = raw;
  if (!text(destination, 2048) || !text(id, 64) || !text(url, 2048) || !text(command, 4096) || !text(authName, 128) || !text(credentialRef, 128)) return undefined;
  if (transport !== "stdio" && transport !== "streamableHttp") return undefined;
  if (!Array.isArray(args) || args.length > MAX_DRAFT_ARGS || !args.every((a): a is string => text(a, 4096))) return undefined;
  if (typeof auth !== "string" || !AUTHS[transport].includes(auth as McpAuth)) return undefined;
  if (urlHoldsSecret(url) || argsHoldSecret(args) || argsHoldSecret(command.split(/\s+/)) || [id, authName, credentialRef].some((v) => isSecretEnv("", v))) return undefined;
  return { destination, id, transport, url, command, args: [...args], auth: auth as McpAuth, authName, credentialRef };
}

export function createMcpServerAdapter(d: McpServerDeps): EditorAdapter<McpServerDraft> {
  /** What the last shown review was of: a confirmation only counts for exactly that write, under the status it showed. */
  const reviewed = new WeakMap<EditorTarget, { write: string; status: string }>();

  /** The digest the lockfile of this scope pins for the server, read from disk: it is not sent anywhere while disabled. */
  async function lockedDigest(target: EditTarget, id: string): Promise<string | undefined> {
    const path = Object.keys(LOCK_PATHS).find((p) => LOCK_PATHS[p] === target.scope)!;
    let base: string;
    try {
      base = await realpath(target.base);
    } catch {
      return undefined;
    }
    const read = await readContained(base, path.split("/"));
    return read.kind === "ok" ? parseLocks([{ path, content: read.text }]).find((l) => l.id === id)?.definitionDigest : undefined;
  }

  function available(): Destination[] {
    const roots = d.roots();
    return destinations(d).map(({ target, label }) => {
      if (target.scope === "global") return { key: destinationKey("global", undefined), label, file: `${d.globalDir().label}/mcp.json`, target };
      const root = roots.find((r) => r.path === target.base)!;
      const dir = PROJECT_LAYOUT.find((l) => l.scope === target.scope)!.dir;
      return { key: destinationKey(target.scope, root.uri), label, file: `${roots.length > 1 ? `${root.name}: ` : ""}${dir}/mcp.json`, target };
    });
  }

  /** The `servers` map of a file, empty when it does not exist; undefined when it cannot be read as one. */
  function serversOf(file: McpFile): Record<string, unknown> | undefined {
    if (file.text === null) return {};
    try {
      const doc: unknown = JSON.parse(file.text.replace(/^\uFEFF/, ""));
      if (!isObject(doc)) return undefined;
      const servers = doc["servers"] ?? {};
      return isObject(servers) ? servers : undefined;
    } catch {
      return undefined;
    }
  }

  const crumb = (label?: string): string => [t("presentation.pages.capabilities"), t("capabilities.tab.servers"), ...(label ? [label] : [])].join(" · ");
  const view = (mode: McpServerView["mode"], all: readonly Destination[]): McpServerView => ({ mode, destinations: all.map(({ key, label, file }) => ({ key, label, file })) });

  async function load(target: EditorTarget): Promise<Loaded<McpServerDraft> | { gone: string }> {
    const all = available();
    if (target.id === undefined) {
      if (all.length === 0) return { gone: t("capabilities.no_destination") };
      const draft: McpServerDraft = { destination: all[0]!.key, id: "", transport: "stdio", url: "", command: "", args: [], auth: "none", authName: "", credentialRef: "" };
      return { draft, revision: "new", data: view("create", all), title: t("editor.mcp.add_title"), crumb: crumb() };
    }
    const found = all.find((x) => x.key === destinationKey(target.scope ?? "", target.root));
    if (!found) {
      // Without trust the project files are only out of reach for now: the draft is kept.
      if (!d.trusted() && target.scope !== "global") throw new Error(t("capabilities.trust.untrusted_workspace"));
      return { gone: t("capabilities.source_unavailable") };
    }
    const file = await readMcpFile(found.target);
    const servers = serversOf(file);
    // A file that cannot be read says nothing about the server: `gone` would drop the draft over a typo.
    if (!servers) throw new Error(t("editor.mcp.unreadable", { file: found.file }));
    const spec = Object.hasOwn(servers, target.id) ? servers[target.id] : undefined;
    if (spec === undefined) return { gone: t("capabilities.source_changed") };
    // An entry the form cannot represent still exists: `gone` would drop the draft over a half-typed edit.
    if (!isObject(spec)) throw new Error(t("editor.mcp.unsupported"));
    const transport = spec["transport"];
    const args = spec["args"] ?? [];
    if ((transport !== "stdio" && transport !== "streamableHttp") || !Array.isArray(args) || !args.every((a) => typeof a === "string")) throw new Error(t("editor.mcp.unsupported"));
    const string = (v: unknown): string => (typeof v === "string" ? v : "");
    const auth = isObject(spec["auth"]) ? spec["auth"] : {};
    const type = AUTHS[transport].find((a) => a === auth["type"]) ?? "none";
    const draft = decode({
      destination: found.key, id: target.id, transport,
      url: transport === "streamableHttp" ? string(spec["url"]) : "",
      command: transport === "stdio" ? string(spec["command"]) : "",
      args: transport === "stdio" ? args : [],
      auth: type,
      authName: string(type === "header" ? auth["name"] : type === "env" ? auth["variable"] : undefined),
      credentialRef: type === "none" ? "" : string(auth["credentialRef"]),
    });
    // What the draft cannot keep (a secret in the address or the arguments, say) is fixed in the file, not copied into a form.
    if (!draft) throw new Error(t("editor.mcp.unsupported"));
    return { draft, revision: file.revision ?? "", data: view("edit", [found]), title: t("editor.mcp.edit_title", { name: target.id }), crumb: crumb(found.label) };
  }

  /** Field errors of values that are filled in; `missing` says a required one is still empty. */
  function check(draft: McpServerDraft, mode: McpServerView["mode"]): { errors: Record<string, string>; missing: boolean } {
    const errors: Record<string, string> = {};
    let missing = false;
    const need = (field: string, value: string, valid: boolean, message: string): void => {
      if (value.trim() === "") missing = true;
      else if (!valid) errors[field] = message;
    };
    if (mode === "create") need("id", draft.id, SERVER_ID.test(draft.id), t("capabilities.add.id_invalid"));
    if (draft.transport === "streamableHttp") need("url", draft.url, isSecureUrl(draft.url), t("capabilities.add.url_invalid"));
    else need("command", draft.command, true, "");
    if (draft.transport === "stdio" && draft.args.length > MAX_ARGS) errors["args"] = t("editor.mcp.too_many_args", { max: MAX_ARGS });
    if (mode === "create" && draft.auth !== "none") {
      if (draft.auth === "header") need("authName", draft.authName, HEADER_NAME.test(draft.authName), t("editor.mcp.header_name_invalid"));
      if (draft.auth === "env") need("authName", draft.authName, VARIABLE_NAME.test(draft.authName), t("editor.mcp.variable_name_invalid"));
      need("credentialRef", draft.credentialRef, CREDENTIAL_REF.test(draft.credentialRef), t("capabilities.add.name_invalid"));
    }
    return { errors, missing };
  }

  /** The entry to write. Editing replaces only how the server is reached; every other property of it stays. */
  function entry(draft: McpServerDraft, current: Record<string, unknown> | undefined): Record<string, unknown> {
    const reach = draft.transport === "streamableHttp"
      ? { url: draft.url.trim() }
      : { command: draft.command.trim(), ...(draft.args.length > 0 || current?.["args"] !== undefined ? { args: draft.args } : {}) };
    if (current) return { ...current, ...reach };
    const auth = draft.auth === "none" ? {} : {
      auth: { type: draft.auth, ...(draft.auth === "header" ? { name: draft.authName } : draft.auth === "env" ? { variable: draft.authName } : {}), credentialRef: draft.credentialRef },
    };
    return { transport: draft.transport, ...reach, ...auth };
  }

  const refuse = (title: string, detail?: string): Outcome<McpServerDraft> => ({ type: "errors", banner: { tone: "error", title, ...(detail ? { text: detail } : {}) } });

  return {
    kind: "mcp-server",
    home: { route: "capabilities", tab: "servers" },
    ...(d.watch ? { watch: d.watch } : {}),
    identity: (target) => (target.id === undefined ? "new" : `${destinationKey(target.scope ?? "", target.root)}|${target.id}`),
    load,
    decode,
    describe(draft, loaded) {
      const { errors, missing } = check(draft, (loaded.data as McpServerView).mode);
      return { primary: t("editor.mcp.review"), disabled: missing || Object.keys(errors).length > 0, errors, footnote: [t("editor.mcp.footnote"), d.enabled() ? "" : t("capabilities.off.saved_only")].filter(Boolean).join(" ") };
    },
    compare(current, mine) {
      const now = current.draft;
      const row = (label: string, a: string, b: string) => ({ label, current: a, proposed: b, changed: a !== b });
      return mine.transport === "streamableHttp"
        ? [row(t("editor.mcp.row_url"), now.url, mine.url)]
        : [row(t("editor.mcp.row_command"), now.command, mine.command), row(t("editor.mcp.row_args"), now.args.join("\n"), mine.args.join("\n"))];
    },
    async submit({ target, draft, loaded, confirmed }) {
      const mode = (loaded.data as McpServerView).mode;
      const editing = mode === "edit";
      // The destination and name of an edit come from what was opened, never from the page.
      const key = editing ? destinationKey(target.scope ?? "", target.root) : draft.destination;
      const found = available().find((x) => x.key === key);
      if (!found) {
        // Trust withdrawn takes the project destinations away; that is not a file that disappeared.
        return !d.trusted() && !key.startsWith("global")
          ? refuse(t("capabilities.trust.untrusted_workspace"))
          : { type: "errors", errors: { destination: t("capabilities.source_unavailable") } };
      }
      const id = editing ? target.id! : draft.id;
      const file = await readMcpFile(found.target);
      if (d.isDirty(file.path)) return refuse(t("editor.mcp.dirty"), found.file);
      const servers = serversOf(file);
      // A file that is not a server map is refused by the edit below, with its own message.
      const current = servers && Object.hasOwn(servers, id) ? servers[id] : undefined;
      if (editing && !isObject(current)) return refuse(t("capabilities.source_changed"));
      if (!editing && current !== undefined) return { type: "errors", errors: { id: t("capabilities.add.id_taken") } };
      // What an edit may not change is taken from the file.
      const base = editing ? (current as Record<string, unknown>) : undefined;
      if (base && base["transport"] !== draft.transport) return refuse(t("capabilities.source_changed"));
      const edit = { kind: "upsert" as const, id, server: entry(draft, base) };
      const next = editMcpText(file.text, edit);
      if (next === file.text) return refuse(t("capabilities.nothing_to_change"));
      const enabled = d.enabled();
      const locked = await lockedDigest(found.target, id);
      // A gateway that cannot be asked does not stop a file write; what it says once it can is then asked about again.
      const trust = await d.snapshot().then((s) => trustState(s, id), () => null);
      const now = { write: JSON.stringify([key, id, file.revision, next]), status: JSON.stringify([enabled, locked ?? null, trust]) };
      const seen = reviewed.get(target);
      if (!confirmed || seen?.write !== now.write || seen.status !== now.status) {
        // A confirmation of something that no longer holds: the new review says why it is being asked again.
        const moved = !confirmed || !seen ? "" : seen.write !== now.write ? t("capabilities.source_changed") : t("editor.mcp.status_changed");
        reviewed.set(target, now);
        return {
          type: "review",
          review: {
            title: editing ? t("capabilities.edit.title", { name: id }) : t("capabilities.add.confirm_title", { name: id, destination: found.label }),
            note: [moved, editing ? t("capabilities.edit.impact") : t("capabilities.add.impact"), enabled ? "" : t("capabilities.off.saved_only"), locked === undefined ? "" : t("editor.mcp.locked")].filter(Boolean).join(" "),
            rows: [{ label: t("editor.mcp.row_file"), current: file.text === null ? t("editor.mcp.new_file") : found.file, proposed: found.file, changed: file.text === null }],
            pre: lineDiff(file.text, next),
            confirmLabel: t("capabilities.write"),
          },
        };
      }
      try {
        await applyServerEdit(found.target, edit, file.revision, { isDirty: (path) => d.isDirty(path) });
      } catch (e) {
        if (!(e instanceof ProtocolError) || e.code !== "Conflict") throw e;
        return refuse(d.isDirty(file.path) ? t("editor.mcp.dirty") : t("capabilities.source_changed"), found.file);
      }
      reviewed.delete(target);
      // The file is written; a gateway that cannot be told now reads it on the next sync.
      let alias: string | undefined;
      try {
        await d.sync();
        alias = await d.select({ id, scope: found.target.scope, folder: found.target.scope === "global" ? undefined : found.target.base });
      } catch (e) {
        d.log(`mcp server editor: sync after write failed: ${e instanceof Error ? e.name : "error"}`);
      }
      d.changed();
      return { type: "done", focus: { route: "capabilities", tab: "servers", ...(alias !== undefined ? { id: alias } : {}) } };
    },
  };
}
