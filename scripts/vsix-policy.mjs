// Files that must never ship inside the VSIX: runtime programs the extension downloads on the user's machine
// (Bun, Python, the Camoufox browser) and the asset manager's private cache. There is no size ceiling, so what keeps
// an unknown runtime or cache out is the allow list: a file the package is not known to need is refused.
// Shared by verify-vsix.mjs and its test.

const RULES = [
  [/(^|\/)bunx?(\.exe)?$/i, "a Bun executable (Bun is provisioned at run time, never bundled)"],
  [/(^|\/)bun-(windows|linux|darwin|freebsd)[a-z0-9._-]*\.(zip|tar\.gz|tgz)$/i, "a Bun release archive"],
  [/(^|\/)camoufox(-bin)?(\.exe)?$/i, "a Camoufox browser executable (the browser is provisioned at run time, never bundled)"],
  [/(^|\/)Camoufox\.app(\/|$)/i, "a Camoufox application bundle"],
  [/(^|\/)camoucat(-bin)?(\.exe)?$/i, "a Camoufox browser executable (published as Camoucat; provisioned at run time, never bundled)"],
  [/(^|\/)Camoucat\.app(\/|$)/i, "a Camoufox application bundle"],
  [/(^|\/)camoucat-[0-9][a-z0-9._-]*\.(zip|tar\.gz|tgz)$/i, "a Camoufox release archive"],
  [/(^|\/)camoufox-[0-9][a-z0-9._-]*\.(zip|tar\.gz|tgz)$/i, "a Camoufox release archive"],
  [/(^|\/)(camoufox\.cfg|camoucfg\.jvv|omni\.ja)$/i, "a Camoufox or Firefox program file"],
  [/(^|\/)SHASUMS256\.txt(\.asc)?$/i, "a downloaded release checksum file"],
  [/(^|\/)\.codemcp-install\.json$/i, "an asset install marker"],
  [/(^|\/)\.(staging|trash|leases)\//i, "asset manager scratch space"],
  [/(^|\/)assets\/[a-z][a-z0-9-]*\/(state\.json|\.lock)$/i, "an asset manager state or lock file"],
  [/\.partial$/i, "a partial download"],
  [/(^|\/)dev-control(\/|$)/i, "the dev-control helper (a development tool, never shipped)"],
];

const ALLOWED = [
  /^(extension\.vsixmanifest|\[Content_Types\]\.xml)$/,
  /^extension\/(package(\.nls(\.[a-z-]+)?)?\.json|readme\.md|changelog\.md|LICENSE\.txt|THIRD_PARTY_(NOTICES\.md|LICENSES\.txt))$/,
  /^extension\/bin\/codemcp-gateway(\.exe)?$/,
  /^extension\/native\/(win32|linux|darwin)-(x64|arm64)\.node(\.sha256)?$/,
  /^extension\/dist\/(extension\.js|components\.json)$/,
  /^extension\/dist\/app\/[a-z-]+\.js$/,
  /^extension\/dist\/app\/assets\/[a-z-]+\.css$/,
  /^extension\/dist\/eval\/(bun-worker\.js|python\/runner\.py)$/,
  /^extension\/media\/branding\/codemcp-[a-z0-9-]+\.(svg|png|woff)$/,
];

/** Whether a path is one the VSIX is meant to carry. A new packaged file needs a rule here. */
export function isExpectedFile(name) {
  return ALLOWED.some((re) => re.test(name));
}

/** The reason a path inside the VSIX is forbidden, or undefined. */
export function forbiddenRuntimeAsset(name) {
  const p = name.replace(/\\/g, "/");
  for (const [re, why] of RULES) if (re.test(p)) return why;
  return undefined;
}

/** Whether a path inside the VSIX is a Bun or Node executable, or a native library under the eval/bun directories (the worker itself is plain script text). */
export function isRuntimeBinary(name) {
  const p = name.replace(/\\/g, "/");
  return /(^|\/)(bun|bun\.exe|node|node\.exe)$/i.test(p) || (/\.(exe|dll|so|dylib|node)$/i.test(p) && /\/(eval|bun)\//i.test(p));
}
