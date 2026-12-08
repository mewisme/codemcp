import { PROTOCOL_VERSION, type BuildIdentity } from "@codemcp/protocol";

declare const __COMPONENT_VERSION__: string | undefined;

/** Injected by `scripts/bundle.mjs` from this extension's package.json. */
export const IDENTITY: BuildIdentity = {
  componentVersion: typeof __COMPONENT_VERSION__ === "string" ? __COMPONENT_VERSION__ : "0.0.0-dev",
  protocolVersion: PROTOCOL_VERSION,
};
