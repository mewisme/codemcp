import { safeEnv } from "../redact.js";

/** Variables that never reach a kernel, whatever else the allow-list grows to hold: CodeMCP's own secrets and endpoints. */
const FORBIDDEN = /^(CODEMCP|CM_|MCP_|OAUTH|CLOUDFLARE|CF_|TUNNEL|BRIDGE|GATEWAY)|(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION|PROOF|NONCE)/i;

/**
 * The environment a kernel starts with: the same allow-list `run_command` uses (PATH, home, temp, locale; no tokens or cloud
 * credentials), minus anything that looks like a CodeMCP secret, gateway endpoint, bridge proof, OAuth value or tunnel
 * credential. The kernel's own private values (`extra`, chosen by the backend, for example a Python path) are added last.
 */
export function kernelEnv(source: NodeJS.ProcessEnv, extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(safeEnv(source))) {
    if (v === undefined || FORBIDDEN.test(k)) continue;
    out[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) out[k] = v;
  return out;
}
