// Files that must never ship inside the VSIX: runtime programs the extension downloads on the user's machine
// (Bun today) and the asset manager's private cache. Shared by verify-vsix.mjs and its test.

const RULES = [
  [/(^|\/)bunx?(\.exe)?$/i, "a Bun executable (Bun is provisioned at run time, never bundled)"],
  [/(^|\/)bun-(windows|linux|darwin|freebsd)[a-z0-9._-]*\.(zip|tar\.gz|tgz)$/i, "a Bun release archive"],
  [/(^|\/)SHASUMS256\.txt(\.asc)?$/i, "a downloaded release checksum file"],
  [/(^|\/)\.codemcp-install\.json$/i, "an asset install marker"],
  [/(^|\/)\.(staging|trash|leases)\//i, "asset manager scratch space"],
  [/(^|\/)assets\/[a-z][a-z0-9-]*\/(state\.json|\.lock)$/i, "an asset manager state or lock file"],
  [/\.partial$/i, "a partial download"],
];

/** The reason a path inside the VSIX is forbidden, or undefined. */
export function forbiddenRuntimeAsset(name) {
  const p = name.replace(/\\/g, "/");
  for (const [re, why] of RULES) if (re.test(p)) return why;
  return undefined;
}
