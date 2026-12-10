import { PROTOCOL_VERSION, type BuildIdentity } from "@codemcp/protocol";
import type { AboutFacts } from "./models.js";

declare const __COMPONENT_VERSION__: string | undefined;

/** Injected by `scripts/bundle.mjs` from this extension's package.json. */
export const IDENTITY: BuildIdentity = {
  componentVersion: typeof __COMPONENT_VERSION__ === "string" ? __COMPONENT_VERSION__ : "0.0.0-dev",
  protocolVersion: PROTOCOL_VERSION,
};

declare const __BUILD_COMMIT__: string | undefined;
declare const __BUILD_DIRTY__: boolean | undefined;
declare const __BUILD_DATE__: string | undefined;

/** Where this bundle came from, injected by `scripts/bundle.mjs`. Never carries a path. */
export const BUILD = {
  commit: typeof __BUILD_COMMIT__ === "string" ? __BUILD_COMMIT__ : "unknown",
  dirty: typeof __BUILD_DIRTY__ === "boolean" ? __BUILD_DIRTY__ : false,
  builtAt: typeof __BUILD_DATE__ === "string" ? __BUILD_DATE__ : "",
};

const field = (pkg: unknown, key: string): string => {
  const v = typeof pkg === "object" && pkg !== null ? (pkg as Record<string, unknown>)[key] : undefined;
  if (typeof v === "string") return v;
  const url = typeof v === "object" && v !== null ? (v as Record<string, unknown>)["url"] : undefined;
  return typeof url === "string" ? url : "";
};

/** The About facts from the manifest and the injected build info. Only a manifest string or `repository.url` is read. */
export function aboutFacts(extensionId: string, packageJson: unknown, editorVersion: string): AboutFacts {
  return { extensionId, version: IDENTITY.componentVersion, commit: BUILD.commit, dirty: BUILD.dirty, builtAt: BUILD.builtAt, repository: field(packageJson, "repository"), license: field(packageJson, "license"), editorVersion };
}
