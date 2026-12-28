import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { ProtocolError, sanitizeDiagnostic } from "@codemcp/protocol";
import type { BreakpointInfo, DebugApi, DebugSessionInfo } from "./editor-api.js";

interface Tracked {
  capabilities?: Record<string, unknown>;
  stoppedThreadId?: number;
  /** A request that lets the program run, until the adapter answers it, and the thread that was stopped before it. */
  resuming?: { seq: unknown; threadId: number };
}

/** Requests that let the program run on. DAP has adapters send no `continued` event for them. */
const RESUMING: ReadonlySet<unknown> = new Set(["continue", "next", "stepIn", "stepOut", "stepBack", "reverseContinue"]);

/** Key added to an inline configuration, by which its session is told from any other that starts meanwhile. */
const LAUNCH_KEY = "__codemcpLaunch";
/** The editor announces a session before it reports the launch as done; this only bounds the wait if it ever does not. */
const ANNOUNCE_MS = 20_000;

/** Adapter messages are DAP: only the two facts the tools rely on are read from them. */
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** Matches the name a session gets from a configuration: the editor fills in `${variables}` before it starts. */
const namePattern = (name: string): RegExp => new RegExp(`^${name.split(/\$\{[^}]*\}/).map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("[^]*")}$`);

/** The configuration names a launch.json compound starts, or undefined when `name` is not a compound. */
function compoundMembers(folder: vscode.WorkspaceFolder, name: string): string[] | undefined {
  const compounds: unknown = vscode.workspace.getConfiguration("launch", folder.uri).get("compounds");
  const compound: unknown = Array.isArray(compounds) ? compounds.find((c) => isRecord(c) && c["name"] === name) : undefined;
  if (!isRecord(compound) || !Array.isArray(compound["configurations"])) return undefined;
  return compound["configurations"].flatMap((c: unknown) => (typeof c === "string" ? [c] : isRecord(c) && typeof c["name"] === "string" ? [c["name"]] : []));
}

/** The public VS Code debug API behind [`DebugApi`]. The tracker is registered once and disposed with the extension. */
export function vscodeDebug(subscriptions: vscode.Disposable[]): DebugApi {
  const tracked = new Map<string, Tracked>();
  const get = (id: string): Tracked => {
    let t = tracked.get(id);
    if (!t) {
      t = {};
      tracked.set(id, t);
    }
    return t;
  };
  subscriptions.push(
    vscode.debug.registerDebugAdapterTrackerFactory("*", {
      createDebugAdapterTracker(session) {
        return {
          // Cleared when the request goes out, so a `stopped` event always wins, whether it comes before or after the answer.
          onWillReceiveMessage(m: unknown) {
            if (!isRecord(m) || m["type"] !== "request" || !RESUMING.has(m["command"])) return;
            const t = get(session.id);
            const a = m["arguments"];
            if (t.stoppedThreadId === undefined || (isRecord(a) && a["singleThread"] === true && a["threadId"] !== t.stoppedThreadId)) return;
            t.resuming = { seq: m["seq"], threadId: t.stoppedThreadId };
            delete t.stoppedThreadId;
          },
          onDidSendMessage(m: unknown) {
            if (!isRecord(m)) return;
            const t = tracked.get(session.id);
            if (t?.resuming !== undefined && m["type"] === "response" && m["request_seq"] === t.resuming.seq) {
              if (m["success"] === false) t.stoppedThreadId ??= t.resuming.threadId; // refused: the thread is still stopped
              delete t.resuming;
            }
            if (t !== undefined && m["type"] === "event" && m["event"] === "thread" && isRecord(m["body"]) && m["body"]["reason"] === "exited") {
              if (t.stoppedThreadId === m["body"]["threadId"]) delete t.stoppedThreadId;
              if (t.resuming?.threadId === m["body"]["threadId"]) delete t.resuming;
            }
            if (m["type"] === "response" && m["command"] === "initialize" && isRecord(m["body"])) get(session.id).capabilities = m["body"];
            if (m["type"] === "event" && m["event"] === "stopped" && isRecord(m["body"]) && typeof m["body"]["threadId"] === "number") get(session.id).stoppedThreadId = m["body"]["threadId"];
            if (m["type"] === "event" && m["event"] === "continued") delete get(session.id).stoppedThreadId;
          },
        };
      },
    }),
    vscode.debug.onDidTerminateDebugSession((s) => tracked.delete(s.id)),
  );
  const info = (s: vscode.DebugSession): DebugSessionInfo => ({ id: s.id, name: s.name, type: s.type, request: String(s.configuration["request"] ?? ""), capabilities: tracked.get(s.id)?.capabilities, stoppedThreadId: tracked.get(s.id)?.stoppedThreadId });
  const live = new Map<string, vscode.DebugSession>();
  /** Sessions already attributed to a launch. */
  const claimed = new Set<string>();
  /** Names whose launch the editor has not finished yet. */
  const starting = new Set<string>();
  subscriptions.push(
    vscode.debug.onDidStartDebugSession((s) => live.set(s.id, s)),
    vscode.debug.onDidTerminateDebugSession((s) => {
      live.delete(s.id);
      claimed.delete(s.id);
    }),
  );
  if (vscode.debug.activeDebugSession) live.set(vscode.debug.activeDebugSession.id, vscode.debug.activeDebugSession);
  const session = (id: string): vscode.DebugSession => {
    const s = live.get(id);
    if (!s) throw new ProtocolError("InvalidRequest", "no such debug session (it may have ended)");
    return s;
  };
  const info2 = (b: vscode.Breakpoint): BreakpointInfo | undefined => {
    if (!(b instanceof vscode.SourceBreakpoint)) return undefined;
    return { id: b.id, uri: b.location.uri.toString(), line: b.location.range.start.line + 1, enabled: b.enabled, condition: b.condition, logMessage: b.logMessage };
  };
  return {
    sessions: () => [...live.values()].map(info),
    async launch(config, folderUri, noDebug) {
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(folderUri));
      if (!folder) throw new ProtocolError("InvalidRequest", "no such workspace folder");
      const name = typeof config === "string" ? config : config.name;
      // Two launches of one name could not be told apart, and a repeated call would run the program twice.
      if (starting.has(name)) throw new ProtocolError("Conflict", `"${name}" is still starting (its preLaunchTask may be running); wait for its session in debug_sessions`);
      const key = typeof config === "string" ? undefined : randomUUID();
      const expected = (typeof config === "string" ? (compoundMembers(folder, config) ?? [config]) : [config.name]).map(namePattern);
      const seen: vscode.DebugSession[] = [];
      let onSeen = (): void => undefined;
      const sub = vscode.debug.onDidStartDebugSession((s) => {
        if (s.parentSession !== undefined) return; // started by another session, not by a launch
        seen.push(s);
        onSeen();
      });
      /** The sessions of this launch: the one with its key, else those with its names; undefined until all are there. */
      const own = (): vscode.DebugSession[] | undefined => {
        const marked = key === undefined ? undefined : seen.find((s) => s.configuration[LAUNCH_KEY] === key);
        if (marked) return [marked];
        const found = seen.filter((s) => !claimed.has(s.id) && s.configuration[LAUNCH_KEY] === undefined && expected.some((e) => e.test(s.configuration.name)));
        if (expected.some((e) => found.filter((s) => e.test(s.configuration.name)).length > expected.filter((o) => o.source === e.source).length)) {
          throw new ProtocolError("Conflict", `another debug session named "${name}" started at the same time, so the one of this launch cannot be told apart; choose one from debug_sessions and adopt it with debug_adopt`);
        }
        return found.length === expected.length ? found : undefined;
      };
      let listenOn = false;
      starting.add(name);
      try {
        let ok: boolean;
        try {
          ok = await vscode.debug.startDebugging(folder, typeof config === "string" ? config : { ...config, [LAUNCH_KEY]: key }, { noDebug });
        } catch (e) {
          // Rejects for a configuration name that launch.json does not have, among others.
          throw new ProtocolError("InvalidRequest", `the editor could not start this debug configuration: ${sanitizeDiagnostic(e instanceof Error ? e.message : String(e))}`);
        }
        if (!ok) throw new ProtocolError("InvalidRequest", "the editor could not start this debug configuration");
        // The wait is bounded only from here: what came before (a preLaunchTask, an adapter starting) takes the time it takes.
        const end = Date.now() + ANNOUNCE_MS;
        let mine = own();
        while (mine === undefined && Date.now() < end) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, end - Date.now());
            onSeen = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          mine = own();
        }
        const [first, ...rest] = mine ?? [];
        if (first === undefined) {
          if (key !== undefined) {
            // The caller is told it failed, so a session that still comes must not run on without an owner.
            listenOn = true;
            onSeen = () => {
              const late = seen.find((s) => s.configuration[LAUNCH_KEY] === key);
              if (!late) return;
              sub.dispose();
              void Promise.resolve(vscode.debug.stopDebugging(late)).catch(() => undefined);
            };
          }
          throw new ProtocolError("DeadlineExceeded", "the editor reported the launch as done but announced no session that belongs to it; look at debug_sessions before launching again");
        }
        for (const s of [first, ...rest]) claimed.add(s.id);
        return [info(first), ...rest.map(info)];
      } finally {
        starting.delete(name);
        if (!listenOn) sub.dispose();
      }
    },
    async request(id, command, args) {
      const s = session(id);
      try {
        const body: unknown = await s.customRequest(command, args);
        return isRecord(body) ? body : {};
      } catch (e) {
        throw new ProtocolError("UnsupportedCapability", `the debug adapter refused ${command}: ${e instanceof Error ? e.message.slice(0, 200) : "error"}`);
      }
    },
    async stop(id) {
      await vscode.debug.stopDebugging(session(id));
    },
    breakpoints: () => vscode.debug.breakpoints.flatMap((b) => info2(b) ?? []),
    addBreakpoint(uri, line, o) {
      const b = new vscode.SourceBreakpoint(new vscode.Location(vscode.Uri.parse(uri), new vscode.Position(line - 1, 0)), true, o.condition, undefined, o.logMessage);
      vscode.debug.addBreakpoints([b]);
      return info2(b)!;
    },
    removeBreakpoints(idList) {
      const drop = vscode.debug.breakpoints.filter((b) => idList.includes(b.id));
      vscode.debug.removeBreakpoints(drop);
      return drop.length;
    },
  };
}
