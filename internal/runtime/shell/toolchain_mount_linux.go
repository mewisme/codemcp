//go:build linux

package shell

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// appendSandboxExecutableMounts exposes only executable files. Parent --dir
// entries are new directories inside the mount namespace, not host binds.
func appendSandboxExecutableMounts(args []string, files []string, workspaceRoot string) ([]string, error) {
	// Bubblewrap refuses commands with more than 9000 argv entries. Each
	// executable can contribute a bind, a symlink and namespace directories;
	// cap discovery far below that limit and reserve space for command args.
	const maximumMappedExecutables = 256
	const maximumMountPathBytes = 96 * 1024
	regular := map[string]string{}
	links := map[string]string{}
	dirs := map[string]bool{}
	mountPathBytes := 0
	for _, original := range files {
		if !filepath.IsAbs(original) || filepath.Clean(original) != original ||
			sandboxPathWithin(workspaceRoot, original) || sandboxPreMountedExecutable(original) {
			continue
		}
		if sandboxForbiddenExecutablePath(original) {
			return nil, fmt.Errorf("%w: host executable overlaps a protected path", ErrAgentShellIsolationUnavailable)
		}
		resolved, err := filepath.EvalSymlinks(original)
		if err != nil || sandboxForbiddenExecutablePath(resolved) || sandboxPathWithin(workspaceRoot, resolved) {
			return nil, fmt.Errorf("%w: invalid host executable link", ErrAgentShellIsolationUnavailable)
		}
		info, err := os.Stat(resolved)
		if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0111 == 0 {
			return nil, fmt.Errorf("%w: host executable is missing or not executable", ErrAgentShellIsolationUnavailable)
		}
		if !sandboxPreMountedExecutable(resolved) {
			if _, exists := regular[resolved]; !exists {
				regular[resolved] = resolved
				mountPathBytes += 2*len(resolved) + 32
			}
		}
		if original != resolved {
			// Resolve the alias to a namespace-visible absolute target. This
			// avoids depending on a mutable host symlink after validation.
			if _, exists := links[original]; !exists {
				links[original] = resolved
				mountPathBytes += len(original) + len(resolved) + 32
			}
		}
		// An oversized host PATH must not make every managed shell command
		// fail to start. Give the selected provider and earlier PATH entries
		// precedence; keep the mount plan bounded for Linux execve ARG_MAX.
		if len(regular)+len(links) >= maximumMappedExecutables || mountPathBytes >= maximumMountPathBytes {
			break
		}
	}
	for path := range regular {
		for parent := filepath.Dir(path); parent != "/" && !sandboxPreMountedExecutable(parent) &&
			!sandboxPathWithin(workspaceRoot, parent); parent = filepath.Dir(parent) {
			dirs[parent] = true
		}
	}
	for path := range links {
		for parent := filepath.Dir(path); parent != "/" && !sandboxPreMountedExecutable(parent) &&
			!sandboxPathWithin(workspaceRoot, parent); parent = filepath.Dir(parent) {
			dirs[parent] = true
		}
	}
	if len(dirs) > 1024 {
		return nil, fmt.Errorf("%w: excessive namespace directory depth for host executable mounts", ErrAgentShellIsolationUnavailable)
	}
	parents := make([]string, 0, len(dirs))
	for path := range dirs {
		parents = append(parents, path)
	}
	sort.Slice(parents, func(i, j int) bool {
		depthI := strings.Count(parents[i], string(os.PathSeparator))
		depthJ := strings.Count(parents[j], string(os.PathSeparator))
		if depthI != depthJ {
			return depthI < depthJ
		}
		return parents[i] < parents[j]
	})
	for _, path := range parents {
		args = append(args, "--dir", path)
	}
	paths := make([]string, 0, len(regular))
	for path := range regular {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	for _, path := range paths {
		args = append(args, "--ro-bind", regular[path], path)
	}
	paths = paths[:0]
	for path := range links {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	for _, path := range paths {
		args = append(args, "--symlink", links[path], path)
	}
	return args, nil
}

func sandboxPreMountedExecutable(path string) bool {
	for _, root := range []string{"/usr", "/bin", "/sbin", "/lib", "/lib64", "/opt"} {
		if sandboxPathWithin(root, path) {
			return true
		}
	}
	return path == "/tmp"
}

func sandboxForbiddenExecutablePath(path string) bool {
	if !filepath.IsAbs(path) {
		return true
	}
	for _, root := range []string{"/etc", "/dev", "/proc", "/sys", "/run", "/root", "/var"} {
		if sandboxPathWithin(root, path) {
			return true
		}
	}
	for _, root := range []string{"/tmp/home", "/tmp/go", "/tmp/cache"} {
		if sandboxPathWithin(root, path) {
			return true
		}
	}
	for _, part := range strings.Split(filepath.Clean(path), string(os.PathSeparator)) {
		switch part {
		case ".cm", ".config", ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker":
			return true
		}
	}
	if strings.Contains(filepath.Clean(path), string(os.PathSeparator)+".local"+string(os.PathSeparator)+"state"+string(os.PathSeparator)) {
		return true
	}
	return false
}
