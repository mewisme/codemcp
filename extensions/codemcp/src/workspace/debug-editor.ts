import * as vscode from "vscode";
import { ProtocolError, sanitizeDiagnostic } from "@codemcp/protocol";
import type { BreakpointInfo, DebugApi, DebugSessionInfo } from "./editor-api.js";

interface Tracked {
  capabilities?: Record<string, unknown>;
  stoppedThreadId?: number;
}

/** Adapter messages are DAP: only the two facts the tools rely on are read from them. */
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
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
          onDidSendMessage(m: unknown) {
            if (!isRecord(m)) return;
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
  subscriptions.push(
    vscode.debug.onDidStartDebugSession((s) => live.set(s.id, s)),
    vscode.debug.onDidTerminateDebugSession((s) => live.delete(s.id)),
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
      const before = new Set(live.keys());
      let stopWaiting = (): void => undefined;
      const started = new Promise<vscode.DebugSession | undefined>((resolve) => {
        const sub = vscode.debug.onDidStartDebugSession((s) => {
          if (!before.has(s.id)) resolve(s);
        });
        const timer = setTimeout(() => resolve(undefined), 20_000);
        stopWaiting = () => {
          sub.dispose();
          clearTimeout(timer);
        };
      });
      try {
        let ok: boolean;
        try {
          ok = await vscode.debug.startDebugging(folder, config, { noDebug });
        } catch (e) {
          // Rejects for a configuration name that launch.json does not have, among others.
          throw new ProtocolError("InvalidRequest", `the editor could not start this debug configuration: ${sanitizeDiagnostic(e instanceof Error ? e.message : String(e))}`);
        }
        if (!ok) throw new ProtocolError("InvalidRequest", "the editor could not start this debug configuration");
        const s = await started;
        if (!s) throw new ProtocolError("DeadlineExceeded", "the debug session did not start in time");
        return info(s);
      } finally {
        stopWaiting();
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
