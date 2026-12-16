import { describe, expect, it } from "vitest";
import { closeFinishedChats, copyPrompt, openPrivateChat, pasteReply, accountDisconnect, accountLogin, type FlowDeps } from "../src/ui/task-flow.js";

type Call = { target: "gateway" | "host"; method: string; payload: Record<string, unknown> };

function harness(opts: { chat?: Record<string, unknown>[]; openError?: string; choices?: (string | undefined)[]; confirms?: boolean[]; paste?: string | undefined; prompt?: string } = {}) {
  const calls: Call[] = [];
  const copied: string[] = [];
  const warned: string[] = [];
  const asked: { message: string; detail: string }[] = [];
  const chats = [...(opts.chat ?? [{ readyToSend: true, modeUsed: "temporary-chat-unpersonalized" }])];
  const choices = [...(opts.choices ?? [])];
  const confirms = [...(opts.confirms ?? [])];
  const d: FlowDeps = {
    identity: () => "ws:1",
    gateway: (method, payload) => {
      calls.push({ target: "gateway", method, payload });
      if (opts.openError && method === "accounts.chat.open") return Promise.reject(new Error(opts.openError));
      if (method.startsWith("accounts.chat.")) return Promise.resolve(chats.shift() ?? {});
      return Promise.resolve({ status: "connected_verified" });
    },
    host: (method, payload) => {
      calls.push({ target: "host", method, payload });
      return Promise.resolve(payload["prompt"] ? { prompt: { prompt: opts.prompt ?? "do the thing" } } : {});
    },
    ui: {
      confirm: (message, detail) => { asked.push({ message, detail }); return Promise.resolve(confirms.shift() ?? true); },
      choose: (message, detail) => { asked.push({ message, detail }); return Promise.resolve(choices.shift()); },
      paste: () => Promise.resolve("paste" in opts ? opts.paste : "the reply"),
      copy: (t) => { copied.push(t); return Promise.resolve(); },
      info: () => undefined,
      warn: (m) => { warned.push(m); },
    },
  };
  return { d, calls, copied, warned, asked };
}
const task = { agentId: "agent-1", provider: "chatgpt-web", attempt: 1 };

describe("guided chat flow", () => {
  it("reports the confirmed privacy mode to the task once the chat may be used, and copies the prompt only on confirmation", async () => {
    const h = harness();
    expect(await openPrivateChat(h.d, task)).toBe(true);
    expect(h.calls.map((c) => c.method)).toEqual(["accounts.chat.open", "agents.monitor"]);
    expect(h.calls[1]!.payload).toMatchObject({ report: "agent-1", kind: "needs_user_action", chatMode: "temporary-chat-unpersonalized" });
    expect(h.copied).toEqual([]);
    expect(await copyPrompt(h.d, task)).toBe(true);
    expect(h.copied).toEqual(["do the thing"]);
    const declined = harness({ confirms: [false] });
    expect(await copyPrompt(declined.d, task)).toBe(false);
    expect(declined.copied).toEqual([]);
  });

  it("never lets the person send before the mode is confirmed: re-checks, and an ordinary chat needs an explicit second confirmation and is recorded", async () => {
    const h = harness({ chat: [{ readyToSend: false, modeRequested: "temporary-chat-unpersonalized", needs: "switch" }, { readyToSend: false, modeRequested: "temporary-chat-unpersonalized", needs: "switch" }, { readyToSend: true, modeUsed: "regular" }], choices: ["Re-check", "Use an ordinary chat"], confirms: [true] });
    expect(await openPrivateChat(h.d, task)).toBe(true);
    const rechecks = h.calls.filter((c) => c.method === "accounts.chat.recheck");
    expect(rechecks.map((c) => c.payload["allowRegular"])).toEqual([false, true]);
    expect(h.calls.at(-1)!.payload).toMatchObject({ chatMode: "regular" });
    const declined = harness({ chat: [{ readyToSend: false, modeRequested: "temporary-chat-unpersonalized", needs: "x" }, { readyToSend: false, modeRequested: "temporary-chat-unpersonalized", needs: "x" }], choices: ["Use an ordinary chat", undefined], confirms: [false] });
    expect(await openPrivateChat(declined.d, task)).toBe(false);
    expect(declined.calls.some((c) => c.payload["allowRegular"] === true)).toBe(false);
    expect(declined.calls.some((c) => c.method === "agents.monitor")).toBe(false);
  });

  it("a missing sign-in is reported to the task, not worked around", async () => {
    const h = harness({ openError: "ChatGPT Web: sign in first" });
    expect(await openPrivateChat(h.d, task)).toBe(false);
    expect(h.calls.at(-1)).toMatchObject({ target: "host", payload: { report: "agent-1", kind: "awaiting_login" } });
    expect(h.warned.join(" ")).toContain("sign in");
  });

  it("hands the pasted reply back through the user-only channel, ignoring an empty paste", async () => {
    const h = harness();
    expect(await pasteReply(h.d, task)).toBe(true);
    expect(h.calls[0]).toMatchObject({ target: "host", method: "agents.monitor", payload: { deliver: "agent-1", text: "the reply" } });
    expect(await pasteReply(harness({ paste: "   " }).d, task)).toBe(false);
    expect(await pasteReply(harness({ paste: undefined }).d, task)).toBe(false);
  });

  it("closes the chat tab of each ended task exactly once", async () => {
    const h = harness();
    const closed = new Set<string>();
    const rows = [{ agentId: "a", state: "completed" }, { agentId: "b", state: "needs_user_action" }, { agentId: "c", state: "interrupted" }];
    await closeFinishedChats(h.d, rows, closed);
    await closeFinishedChats(h.d, rows, closed);
    expect(h.calls.map((c) => c.payload["agentId"])).toEqual(["a", "c"]);
  });

  it("sign-in and disconnect ask first and say what happens", async () => {
    const h = harness({ confirms: [false, true] });
    await accountLogin(h.d, { id: "chatgpt-web", name: "ChatGPT Web" });
    expect(h.calls).toEqual([]);
    expect(h.asked[0]!.detail).toContain("never sees or stores your password");
    await accountDisconnect(h.d, { id: "chatgpt-web", name: "ChatGPT Web" });
    expect(h.calls).toEqual([{ target: "gateway", method: "accounts.disconnect", payload: { provider: "chatgpt-web" } }]);
  });
});
