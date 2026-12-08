"use strict";
// A small but real Debug Adapter Protocol implementation run inline by the editor. The editor side of the debug stack is the
// real one; this adapter only answers requests with fixed program state: one thread, one frame, one variable.
const vscode = require("vscode");

class FixtureAdapter {
  constructor() {
    this.emitter = new vscode.EventEmitter();
    this.onDidSendMessage = this.emitter.event;
    this.seq = 1;
    this.program = "";
  }
  send(m) { this.emitter.fire({ seq: this.seq++, ...m }); }
  handleMessage(m) {
    const reply = (body = {}, success = true, message) => this.send({ type: "response", request_seq: m.seq, success, command: m.command, body, message });
    const stopped = (reason) => this.send({ type: "event", event: "stopped", body: { reason, threadId: 1, allThreadsStopped: true } });
    switch (m.command) {
      case "initialize": reply({ supportsConfigurationDoneRequest: true, supportsEvaluateForHovers: true }); this.send({ type: "event", event: "initialized" }); break;
      case "launch": this.program = String((m.arguments && m.arguments.program) || ""); reply(); break;
      case "setBreakpoints": reply({ breakpoints: ((m.arguments && m.arguments.breakpoints) || []).map((b) => ({ verified: true, line: b.line })) }); break;
      case "setExceptionBreakpoints": reply(); break;
      case "configurationDone": reply(); stopped("entry"); break;
      case "threads": reply({ threads: [{ id: 1, name: "main" }] }); break;
      case "stackTrace": reply({ stackFrames: [{ id: 100, name: "main", source: { path: this.program, name: "app" }, line: 2, column: 1 }], totalFrames: 1 }); break;
      case "scopes": reply({ scopes: [{ name: "Locals", variablesReference: 200, expensive: false }] }); break;
      case "variables": reply({ variables: [{ name: "answer", value: "42", type: "number", variablesReference: 0 }, { name: "apiKey", value: "Bearer abcdefghijklmnopqrstuvwxyz0123", variablesReference: 0 }] }); break;
      case "evaluate": reply({ result: "evaluated " + m.arguments.expression, variablesReference: 0 }); break;
      case "next": case "stepIn": case "stepOut": reply(); stopped("step"); break;
      case "continue": reply({ allThreadsContinued: true }); this.send({ type: "event", event: "continued", body: { threadId: 1, allThreadsContinued: true } }); break;
      case "pause": reply(); stopped("pause"); break;
      case "disconnect": case "terminate": reply(); this.send({ type: "event", event: "terminated" }); break;
      default: reply({}, false, "unsupported request " + m.command);
    }
  }
  dispose() { this.emitter.dispose(); }
}

exports.activate = (context) => {
  context.subscriptions.push(vscode.debug.registerDebugAdapterDescriptorFactory("codemcp-fixture", { createDebugAdapterDescriptor: () => new vscode.DebugAdapterInlineImplementation(new FixtureAdapter()) }));
};
