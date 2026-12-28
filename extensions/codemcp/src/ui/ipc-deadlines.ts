/**
 * How long this window waits for the answer to a request it sends to the gateway.
 *
 * Most requests are answered from memory and get `DEFAULT_MS`. A request whose handler in the gateway waits for something else (a
 * tunnel's registration, a model provider, the owner of a process) is listed here with a time beyond the longest wait of that handler.
 * Otherwise the window gives up first: the person reads a failure while the gateway goes on and finishes the work. A new slow method
 * needs one line in `SLOW`; callers pass no timeout of their own.
 */
const DEFAULT_MS = 10_000;

/** The longest profile timeout is 600 s. */
const PROVIDER_MS = 610_000;
/**
 * A connector start: up to 15 s for a Quick Tunnel's address and 20 s for its registration, and OAuth may need a second one. Changes
 * that decide who may get in are made one at a time in the gateway, so each of them may first wait for such a start.
 */
const TUNNEL_MS = 90_000;
/** Reading the tunnels waits for a Quick Tunnel that is just starting. */
const TUNNEL_STATUS_MS = 45_000;
/** Stopping work: the host lists it (8 s), each owner ends it (15 s), the gateway waits for the confirmations (10 s) and looks again. */
const STOP_MS = 60_000;

/**
 * Connecting a server is up to 20 s for the first answer and four listings, each up to the server's own `timeoutMs` (600 s at most),
 * and all of it once more with a renewed token (60 s). Refreshing is the listings only.
 */
const SERVER_MS = 5_000_000;
/** A step of an authorization is given 60 s at the authorization server. */
const SIGN_IN_MS = 90_000;

const SLOW: Readonly<Partial<Record<string, number>>> = {
  "model.endpoint.discover": PROVIDER_MS,
  "model.endpoint.test": PROVIDER_MS,
  "tunnel.cloudflare.configure": TUNNEL_MS,
  "tunnel.cloudflare.quick.start": TUNNEL_MS,
  "tunnel.cloudflare.stop": TUNNEL_MS,
  "tunnel.cloudflare.status": TUNNEL_STATUS_MS,
  "tunnel.openai.configure": TUNNEL_MS,
  "tunnel.openai.clear": TUNNEL_MS,
  "oauth.configure": TUNNEL_MS,
  "oauth.ensure": TUNNEL_MS,
  "auth.apply": TUNNEL_MS,
  "ingress.setLocalAuth": TUNNEL_MS,
  "capabilities.connect": SERVER_MS,
  "capabilities.refresh": SERVER_MS,
  "capabilities.oauth.begin": SIGN_IN_MS,
  "capabilities.oauth.complete": SIGN_IN_MS,
  "capabilities.oauth.revoke": SIGN_IN_MS,
  "coordinator.deactivate": STOP_MS,
  "coordinator.reconcile": STOP_MS,
  "operations.stop": STOP_MS,
  "operations.stopEligible": STOP_MS,
};

/** The time the window gives `method` before it reports that the gateway did not answer. */
export function controlTimeoutMs(method: string): number {
  return SLOW[method] ?? DEFAULT_MS;
}
