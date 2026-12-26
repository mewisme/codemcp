import * as React from "react";
import { describe, expect, it, vi } from "vitest";
import type { McpServerDraft, McpServerView } from "../src/ui/editors/kinds/mcp-server-types.js";
import { McpServerForm } from "../src/webview/editor/kinds/mcp-server.js";

// The CSP nonce is read from the document as soon as the page modules load.
vi.hoisted(() => { Object.assign(globalThis, { document: { querySelector: () => null, documentElement: { lang: "" } } }); });

const data: McpServerView = { mode: "create", destinations: [] };

/** The patch the form sends when the other transport is picked. */
function switchTo(transport: McpServerDraft["transport"], draft: McpServerDraft): Partial<McpServerDraft> | undefined {
  let patch: Partial<McpServerDraft> | undefined;
  const pick = (node: React.ReactNode): void => {
    React.Children.forEach(node, (child) => {
      if (!React.isValidElement<{ field?: string; onChange?: (v: string) => void; children?: React.ReactNode }>(child)) return;
      if (child.props.field === "transport") child.props.onChange?.(transport);
      pick(child.props.children);
    });
  };
  pick(McpServerForm({ draft, data, errors: {}, disabled: false, change: (p) => { patch = p; }, action: () => undefined }));
  return patch;
}

describe("switching the transport", () => {
  it("drops the fields of the one being left, so a refused value cannot stay hidden", () => {
    const draft: McpServerDraft = { destination: "global", id: "web", transport: "streamableHttp", url: "https://example.test/?token=x", command: "tool", args: ["a"], auth: "none", authName: "", credentialRef: "" };
    expect(switchTo("stdio", draft)).toMatchObject({ transport: "stdio", url: "" });
    expect(switchTo("streamableHttp", { ...draft, transport: "stdio" })).toMatchObject({ command: "", args: [] });
  });
});
