//go:build linux

package shell

import (
	"debug/elf"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// includeELFRunpathLibraries maps only individual ELF dependencies that can
// be resolved through the binary's explicit RUNPATH/RPATH. System libraries
// live under the sandbox's existing readonly /usr and /lib mounts. It does
// not bind entire runtime directories or execute the host dynamic loader.
func (set *sandboxExecutableMountSet) includeELFRunpathLibraries(executable, workspaceRoot string, seen map[string]bool, depth int) error {
	const maximumLibraryDepth = 8
	if depth > maximumLibraryDepth {
		return fmt.Errorf("%w: ELF library closure exceeds depth limit", ErrAgentShellIsolationUnavailable)
	}
	image, err := elf.Open(executable)
	if err != nil {
		return nil // scripts and non-ELF files have no DT_NEEDED entries
	}
	defer image.Close()
	runpaths, err := image.DynString(elf.DT_RUNPATH)
	if err != nil || len(runpaths) == 0 {
		runpaths, _ = image.DynString(elf.DT_RPATH)
	}
	needed, err := image.ImportedLibraries()
	if err != nil {
		return fmt.Errorf("%w: inspect ELF dynamic dependencies", ErrAgentShellIsolationUnavailable)
	}
	if len(needed) > 256 || len(runpaths) > 32 {
		return fmt.Errorf("%w: ELF dependency metadata exceeds limits", ErrAgentShellIsolationUnavailable)
	}
	for _, library := range needed {
		if library == "" || library == "." || library == ".." || len(library) > 255 || filepath.Base(library) != library || strings.ContainsAny(library, "/\\\x00") {
			return fmt.Errorf("%w: invalid ELF library name", ErrAgentShellIsolationUnavailable)
		}
		found := false
		for _, entries := range runpaths {
			for _, item := range strings.Split(entries, ":") {
				if item == "" {
					continue
				}
				item = strings.ReplaceAll(item, "${ORIGIN}", filepath.Dir(executable))
				item = strings.ReplaceAll(item, "$ORIGIN", filepath.Dir(executable))
				if !filepath.IsAbs(item) || strings.Contains(item, "$") {
					continue
				}
				directory := filepath.Clean(item)
				if sandboxForbiddenExecutablePath(directory) {
					continue
				}
				candidate := filepath.Join(directory, library)
				if _, err := os.Stat(candidate); err != nil {
					continue
				}
				if err := set.includeELFSharedLibrary(candidate, workspaceRoot, seen, depth+1); err != nil {
					return err
				}
				found = true
				break
			}
			if found {
				break
			}
		}
		// The loader is not guaranteed to find an omitted dependency. Prove
		// that a missing RUNPATH library is visible in a read-only system
		// library root; never assume an arbitrary DT_NEEDED name exists.
		if !found && !sandboxSystemLibraryAvailable(library) {
			return fmt.Errorf("%w: unresolved ELF dependency %q", ErrAgentShellIsolationUnavailable, library)
		}
	}
	return nil
}

// sandboxSystemLibraryAvailable is deliberately restricted to library roots
// already mounted read-only by the Bubblewrap launcher. Distributions place
// their multi-arch libraries one directory below /usr/lib or /lib.
func sandboxSystemLibraryAvailable(name string) bool {
	const maxArchitectureDirectories = 128
	for _, root := range []string{"/lib", "/lib64", "/usr/lib", "/usr/lib64", "/usr/local/lib"} {
		if !sandboxPreMountedExecutable(root) {
			continue
		}
		if sandboxSystemLibraryFile(filepath.Join(root, name)) {
			return true
		}
		entries, err := os.ReadDir(root)
		if err != nil {
			continue
		}
		// ReadDir returns sorted names; never recurse arbitrarily deep or
		// traverse a host-controlled library tree.
		names := make([]string, 0, len(entries))
		for _, entry := range entries {
			if entry.IsDir() && !entry.Type().IsRegular() {
				names = append(names, entry.Name())
			}
		}
		sort.Strings(names)
		for i, subdir := range names {
			if i >= maxArchitectureDirectories {
				break
			}
			if sandboxSystemLibraryFile(filepath.Join(root, subdir, name)) {
				return true
			}
		}
	}
	return false
}

func sandboxSystemLibraryFile(path string) bool {
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil || !sandboxPreMountedExecutable(resolved) || sandboxForbiddenExecutablePath(resolved) {
		return false
	}
	info, err := os.Stat(resolved)
	return err == nil && info.Mode().IsRegular()
}

func (set *sandboxExecutableMountSet) includeELFSharedLibrary(original, workspaceRoot string, seen map[string]bool, depth int) error {
	if depth > 8 {
		return fmt.Errorf("%w: ELF shared-library chain is too deep", ErrAgentShellIsolationUnavailable)
	}
	if !filepath.IsAbs(original) || filepath.Clean(original) != original || sandboxForbiddenExecutablePath(original) {
		return fmt.Errorf("%w: invalid ELF shared-library path", ErrAgentShellIsolationUnavailable)
	}
	if sandboxPreMountedExecutable(original) || sandboxPathWithin(workspaceRoot, original) {
		return nil
	}
	resolved, err := filepath.EvalSymlinks(original)
	if err != nil || sandboxForbiddenExecutablePath(resolved) || sandboxPathWithin(workspaceRoot, resolved) {
		return fmt.Errorf("%w: protected or broken ELF library link", ErrAgentShellIsolationUnavailable)
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.Mode().IsRegular() {
		return fmt.Errorf("%w: invalid ELF shared library", ErrAgentShellIsolationUnavailable)
	}
	if seen[resolved] {
		return nil
	}
	seen[resolved] = true
	defer delete(seen, resolved)
	if !sandboxPreMountedExecutable(resolved) {
		if _, ok := set.regular[resolved]; !ok {
			set.regular[resolved] = resolved
			set.mountPathBytes += 2*len(resolved) + 32
		}
	}
	if original != resolved {
		if _, ok := set.links[original]; !ok {
			set.links[original] = resolved
			set.mountPathBytes += len(original) + len(resolved) + 32
		}
	}
	return set.includeELFRunpathLibraries(resolved, workspaceRoot, seen, depth)
}
