// What the shipped native binaries need from the machine they are loaded on, read from the files themselves (no dumpbin,
// objdump or ldd, so the answer is the same on every build host).
//  - Windows (PE): the DLLs named in the import and delay-import tables. The Visual C++ runtime is not part of Windows, so a
//    binary must not import it.
//  - Linux (ELF): the libraries (DT_NEEDED) and the symbol versions (.gnu.version_r) the loader insists on. They bound the
//    oldest distribution the package starts on, which is why the ceiling is fixed here and not left to the build image.
// Shared by build-native.mjs, verify-vsix.mjs and their test.

/** The newest symbol versions a Linux binary may ask for: glibc 2.17 and libstdc++ of GCC 4.8, the floor of VS Code 1.82. */
export const LINUX_CEILING = { GLIBC: "2.17", GLIBCXX: "3.4.18", CXXABI: "1.3.7", GCC: "4.8.0" };

const VC_RUNTIME = /^(vcruntime|msvcp|msvcr|concrt|vccorlib|vcomp|vcamp|ucrtbased)[0-9a-z_]*\.dll$/i;
/** Libraries that come with glibc and GCC on every supported distribution. */
const SYSTEM_LIBRARY = /^(lib(c|m|dl|rt|pthread|util|gcc_s|stdc\+\+)\.so\.\d+|ld-linux-[a-z0-9_-]+\.so\.\d+)$/;

const cstr = (buf, at) => buf.toString("latin1", at, buf.indexOf(0, at));

/** The DLL names a 64-bit PE file imports (import and delay-import tables). */
export function peImports(buf) {
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) throw new Error("not a PE file");
  const pe = buf.readUInt32LE(0x3c);
  if (buf.readUInt32LE(pe) !== 0x4550) throw new Error("not a PE file");
  const opt = pe + 24;
  if (buf.readUInt16LE(opt) !== 0x20b) throw new Error("not a 64-bit PE file");
  const sections = Array.from({ length: buf.readUInt16LE(pe + 6) }, (_, i) => {
    const s = opt + buf.readUInt16LE(pe + 20) + i * 40;
    return { va: buf.readUInt32LE(s + 12), size: Math.max(buf.readUInt32LE(s + 8), buf.readUInt32LE(s + 16)), raw: buf.readUInt32LE(s + 20) };
  });
  const offset = (rva) => {
    const s = sections.find((x) => rva >= x.va && rva < x.va + x.size);
    if (!s) throw new Error(`PE address ${rva} is outside every section`);
    return rva - s.va + s.raw;
  };
  const directories = buf.readUInt32LE(opt + 108);
  const names = [];
  // [directory index, descriptor size, offset of the name field]
  for (const [index, size, field] of [[1, 20, 12], [13, 32, 4]]) {
    const rva = index < directories ? buf.readUInt32LE(opt + 112 + index * 8) : 0;
    if (rva === 0) continue;
    for (let d = offset(rva); buf.readUInt32LE(d + field) !== 0; d += size) names.push(cstr(buf, offset(buf.readUInt32LE(d + field))));
  }
  return names;
}

/** The libraries and the required symbol versions of a 64-bit little-endian ELF file. A weak version is one the loader may miss. */
export function elfRequirements(buf) {
  if (buf.length < 64 || buf.readUInt32BE(0) !== 0x7f454c46 || buf[4] !== 2 || buf[5] !== 1) throw new Error("not a 64-bit little-endian ELF file");
  const num = (at) => Number(buf.readBigUInt64LE(at));
  // Program headers, not sections: they are what the loader reads, and stripping cannot remove them.
  const segments = Array.from({ length: buf.readUInt16LE(56) }, (_, i) => {
    const p = num(32) + i * buf.readUInt16LE(54);
    return { type: buf.readUInt32LE(p), offset: num(p + 8), vaddr: num(p + 16), size: num(p + 32) };
  });
  const offset = (va) => {
    const s = segments.find((x) => x.type === 1 && va >= x.vaddr && va < x.vaddr + x.size);
    if (!s) throw new Error(`ELF address ${va} is outside every segment`);
    return va - s.vaddr + s.offset;
  };
  const dynamic = segments.find((s) => s.type === 2);
  const needed = [];
  const versions = [];
  if (!dynamic) return { needed, versions };
  const tags = [];
  for (let at = dynamic.offset; at < dynamic.offset + dynamic.size && num(at) !== 0; at += 16) tags.push([num(at), num(at + 8)]);
  const tag = (t) => tags.find(([k]) => k === t)?.[1];
  const strtab = offset(tag(5));
  for (const [k, v] of tags) if (k === 1) needed.push(cstr(buf, strtab + v));
  const verneed = tag(0x6ffffffe);
  if (verneed !== undefined) {
    for (let at = offset(verneed), next = -1; next !== 0; at += next) {
      const file = cstr(buf, strtab + buf.readUInt32LE(at + 4));
      for (let aux = at + buf.readUInt32LE(at + 8), step = -1; step !== 0; aux += step) {
        versions.push({ file, name: cstr(buf, strtab + buf.readUInt32LE(aux + 8)), weak: (buf.readUInt16LE(aux + 4) & 2) !== 0 });
        step = buf.readUInt32LE(aux + 12);
      }
      next = buf.readUInt32LE(at + 12);
    }
  }
  return { needed, versions };
}

const newer = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};

/** What keeps a shipped binary from loading on a supported machine; `platform` is the VSIX platform (win32, linux or darwin). */
export function nativeProblems(buf, platform) {
  if (platform === "darwin") return [];
  try {
    if (platform === "win32") return [...new Set(peImports(buf))].filter((n) => VC_RUNTIME.test(n)).map((n) => `imports ${n}: the Visual C++ runtime is not part of Windows, link it statically`);
    const { needed, versions } = elfRequirements(buf);
    return [
      ...needed.filter((n) => !SYSTEM_LIBRARY.test(n)).map((n) => `needs ${n}, which a Linux machine may not have`),
      ...versions.flatMap(({ file, name, weak }) => {
        const [, set, version] = /^([A-Z]+)_(\d[\d.]*)$/.exec(name) ?? [];
        const ceiling = LINUX_CEILING[set];
        return weak || (ceiling !== undefined && !newer(version, ceiling)) ? [] : [`needs ${name} of ${file}${ceiling ? `; the newest allowed is ${set}_${ceiling}` : ""}`];
      }),
    ];
  } catch (e) {
    return [`cannot be read as a ${platform} binary: ${e.message}`];
  }
}
