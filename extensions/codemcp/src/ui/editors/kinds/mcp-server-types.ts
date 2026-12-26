// The draft and view model of the `mcp-server` form editor, shared by its adapter and its page. No imports.
export type McpTransport = "stdio" | "streamableHttp";
export type McpAuth = "none" | "env" | "bearer" | "header" | "oauth";

export interface McpServerDraft {
  /** Key of the destination file; fixed when editing. */
  destination: string;
  id: string;
  transport: McpTransport;
  url: string;
  command: string;
  /** One argument per entry, passed to the process as is. */
  args: string[];
  auth: McpAuth;
  /** Header name or environment variable, for those authentication types. */
  authName: string;
  /** Name of the stored credential; never the credential. */
  credentialRef: string;
}

export interface McpServerView {
  mode: "create" | "edit";
  destinations: { key: string; label: string; file: string }[];
}
