//go:build linux

package shell

import (
	"bytes"
	"debug/elf"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

type sandboxExecutableMountSet struct {
	regular        map[string]string
	links          map[string]string
	mountPathBytes int
}

func newSandboxExecutableMountSet() sandboxExecutableMountSet {
	return sandboxExecutableMountSet{regular: map[string]string{}, links: map[string]string{}}
}

func (set sandboxExecutableMountSet) clone() sandboxExecutableMountSet {
	next := newSandboxExecutableMountSet()
	for path, source := range set.regular {
		next.regular[path] = source
	}
	for path, target := range set.links {
		next.links[path] = target
	}
	next.mountPathBytes = set.mountPathBytes
	return next
}

func (set *sandboxExecutableMountSet) include(path, workspaceRoot string, available map[string][]string, seen map[string]bool, depth int) error {
	const maximumInterpreterDepth = 4
	if depth > maximumInterpreterDepth {
		return fmt.Errorf("%w: host executable interpreter chain is too deep", ErrAgentShellIsolationUnavailable)
	}
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || sandboxForbiddenExecutablePath(path) {
		return fmt.Errorf("%w: invalid or protected host executable path", ErrAgentShellIsolationUnavailable)
	}
	if sandboxPathWithin(workspaceRoot, path) {
		return nil
	}
	if sandboxPreMountedExecutable(path) {
		resolved, err := filepath.EvalSymlinks(path)
		if err != nil || sandboxForbiddenExecutablePath(resolved) {
			return fmt.Errorf("%w: unsafe system executable symlink", ErrAgentShellIsolationUnavailable)
		}
		if sandboxPreMountedExecutable(resolved) || sandboxPathWithin(workspaceRoot, resolved) {
			return nil
		}
		// A system PATH alias can resolve into a custom toolchain path. The
		// alias remains in the readonly system tree, but its target still
		// needs an individual verified file mount.
		return set.include(resolved, workspaceRoot, available, seen, depth+1)
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil || sandboxForbiddenExecutablePath(resolved) || sandboxPathWithin(workspaceRoot, resolved) {
		return fmt.Errorf("%w: invalid host executable link", ErrAgentShellIsolationUnavailable)
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0111 == 0 {
		return fmt.Errorf("%w: host executable is missing or not executable", ErrAgentShellIsolationUnavailable)
	}
	if seen[resolved] {
		return fmt.Errorf("%w: cyclic host executable interpreter", ErrAgentShellIsolationUnavailable)
	}
	seen[resolved] = true
	defer delete(seen, resolved)
	if !sandboxPreMountedExecutable(resolved) {
		if _, exists := set.regular[resolved]; !exists {
			set.regular[resolved] = resolved
			set.mountPathBytes += 2*len(resolved) + 32
		}
	}
	if path != resolved {
		if _, exists := set.links[path]; !exists {
			set.links[path] = resolved
			set.mountPathBytes += len(path) + len(resolved) + 32
		}
	}
	if sandboxPreMountedExecutable(resolved) {
		return nil
	}
	interpreter, envName, err := sandboxShebangInterpreter(resolved, info)
	if err != nil {
		return fmt.Errorf("%w: inspect host executable interpreter: %v", ErrAgentShellIsolationUnavailable, err)
	}
	if envName != "" {
		for _, candidate := range available[envName] {
			return set.include(candidate, workspaceRoot, available, seen, depth+1)
		}
		// An env-style shebang can refer to a system interpreter already
		// mounted by Bubblewrap, even when system PATH dirs were not scanned.
		for _, root := range []string{"/usr/local/bin", "/usr/bin", "/bin"} {
			candidate := filepath.Join(root, envName)
			if info, err := os.Stat(candidate); err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0111 != 0 {
				return set.include(candidate, workspaceRoot, available, seen, depth+1)
			}
		}
		return fmt.Errorf("%w: host shebang interpreter unavailable", ErrAgentShellIsolationUnavailable)
	}
	if interpreter != "" {
		if err := set.include(interpreter, workspaceRoot, available, seen, depth+1); err != nil {
			return err
		}
	}
	return set.includeELFRunpathLibraries(resolved, workspaceRoot, map[string]bool{}, 0)
}

func sandboxShebangInterpreter(path string, validated os.FileInfo) (absolute, envName string, err error) {
	f, err := os.Open(path)
	if err != nil {
		return "", "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0111 == 0 || !os.SameFile(info, validated) {
		return "", "", fmt.Errorf("host executable changed before interpreter inspection")
	}
	var header [256]byte
	n, readErr := io.ReadFull(f, header[:])
	if readErr != nil && readErr != io.EOF && readErr != io.ErrUnexpectedEOF {
		return "", "", readErr
	}
	if n < 2 || !bytes.Equal(header[:2], []byte("#!")) {
		// Executable scripts use shebangs; native ELF images may require a
		// separately installed dynamic loader from PT_INTERP. Discover that
		// loader explicitly rather than assuming it exists in the namespace.
		if n >= 4 && bytes.Equal(header[:4], []byte("\x7fELF")) {
			image, err := elf.NewFile(f)
			if err != nil {
				return "", "", fmt.Errorf("inspect ELF program: %w", err)
			}
			defer image.Close()
			for _, program := range image.Progs {
				if program.Type != elf.PT_INTERP {
					continue
				}
				if program.Filesz < 2 || program.Filesz > 4096 {
					return "", "", fmt.Errorf("invalid ELF interpreter size")
				}
				data, err := io.ReadAll(io.LimitReader(program.Open(), 4097))
				if err != nil || len(data) < 2 || data[len(data)-1] != 0 || bytes.IndexByte(data[:len(data)-1], 0) >= 0 {
					return "", "", fmt.Errorf("invalid ELF interpreter data")
				}
				loader := string(data[:len(data)-1])
				if !filepath.IsAbs(loader) || filepath.Clean(loader) != loader {
					return "", "", fmt.Errorf("invalid ELF interpreter path")
				}
				return loader, "", nil
			}
		}
		return "", "", nil
	}
	line := header[2:n]
	if end := bytes.IndexByte(line, '\n'); end >= 0 {
		line = line[:end]
	} else if n == len(header) {
		return "", "", fmt.Errorf("host executable shebang exceeds interpreter header limit")
	}
	if bytes.IndexByte(line, 0) >= 0 {
		return "", "", fmt.Errorf("host executable contains invalid shebang")
	}
	fields := strings.Fields(string(line))
	if len(fields) == 0 {
		return "", "", fmt.Errorf("host executable contains empty shebang")
	}
	command := fields[0]
	if !filepath.IsAbs(command) || filepath.Clean(command) != command {
		return "", "", fmt.Errorf("host executable contains invalid interpreter path")
	}
	if command != "/usr/bin/env" && command != "/bin/env" {
		return command, "", nil
	}
	if len(fields) < 2 {
		return "", "", nil
	}
	name := fields[1]
	if name == "-S" {
		if len(fields) < 3 {
			return "", "", nil
		}
		name = fields[2]
	} else if len(fields) != 2 {
		return "", "", nil
	}
	if filepath.IsAbs(name) {
		return name, "", nil
	}
	if name == "" || name == "." || name == ".." || name[0] == '-' || strings.ContainsAny(name, "/\\=\x00") {
		return "", "", fmt.Errorf("unsupported env shebang interpreter name")
	}
	// Any safe executable name can be an interpreter. Language-specific
	// allowlists would silently break custom host-installed runtimes.
	return "", name, nil
}

// appendSandboxExecutableMounts exposes only executable files. Parent --dir
// entries are new directories inside the mount namespace, not host binds.
func appendSandboxExecutableMounts(args []string, files []string, workspaceRoot string) ([]string, error) {
	required := ""
	if len(files) > 0 {
		required = files[0]
	}
	return appendSandboxExecutableMountsRequired(args, files, workspaceRoot, required)
}

// The shell provider is mandatory, while other host PATH executables are
// opportunistic. A broken optional binary cannot block unrelated agent tools.
func appendSandboxExecutableMountsRequired(args []string, files []string, workspaceRoot, required string) ([]string, error) {
	// Bubblewrap refuses commands with more than 9000 argv entries. Each
	// executable can contribute a bind, a symlink and namespace directories;
	// cap discovery far below that limit and reserve space for command args.
	const maximumMappedExecutables = 256
	const maximumMountPathBytes = 96 * 1024
	mounts := newSandboxExecutableMountSet()
	dirs := map[string]bool{}
	available := make(map[string][]string, len(files))
	for _, path := range files {
		if filepath.IsAbs(path) && filepath.Clean(path) == path {
			name := filepath.Base(path)
			available[name] = append(available[name], path)
		}
	}
	processed := make(map[string]bool, len(files))
	// The required shell provider must be resolved before optional PATH
	// entries. Otherwise a large host PATH can fill the mount budget first,
	// silently omit the provider, and leave every agent command unlaunchable.
	if required != "" {
		if !filepath.IsAbs(required) || filepath.Clean(required) != required {
			return nil, fmt.Errorf("%w: required shell executable is not absolute", ErrAgentShellIsolationUnavailable)
		}
		if err := mounts.include(required, workspaceRoot, available, map[string]bool{}, 0); err != nil {
			return nil, err
		}
		if len(mounts.regular)+len(mounts.links) > maximumMappedExecutables || mounts.mountPathBytes > maximumMountPathBytes {
			return nil, fmt.Errorf("%w: required shell executable exceeds safe mount budget", ErrAgentShellIsolationUnavailable)
		}
		processed[required] = true
	}
	for _, original := range files {
		if !filepath.IsAbs(original) || filepath.Clean(original) != original ||
			sandboxPathWithin(workspaceRoot, original) || sandboxPreMountedExecutable(original) || processed[original] {
			continue
		}
		processed[original] = true
		candidate := mounts.clone()
		if err := candidate.include(original, workspaceRoot, available, map[string]bool{}, 0); err != nil {
			if original == required {
				return nil, err
			}
			continue
		}
		if len(candidate.regular)+len(candidate.links) > maximumMappedExecutables ||
			candidate.mountPathBytes > maximumMountPathBytes {
			break
		}
		mounts = candidate
		// An oversized host PATH must not make every managed shell command
		// fail to start. Give the selected provider and earlier PATH entries
		// precedence; keep the mount plan bounded for Linux execve ARG_MAX.
		if len(mounts.regular)+len(mounts.links) >= maximumMappedExecutables || mounts.mountPathBytes >= maximumMountPathBytes {
			break
		}
	}
	for path := range mounts.regular {
		for parent := filepath.Dir(path); parent != "/" && !sandboxPreMountedExecutable(parent) &&
			!sandboxPathWithin(workspaceRoot, parent); parent = filepath.Dir(parent) {
			dirs[parent] = true
		}
	}
	for path := range mounts.links {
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
	paths := make([]string, 0, len(mounts.regular))
	for path := range mounts.regular {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	for _, path := range paths {
		args = append(args, "--ro-bind", mounts.regular[path], path)
	}
	paths = paths[:0]
	for path := range mounts.links {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	for _, path := range paths {
		args = append(args, "--symlink", mounts.links[path], path)
	}
	return args, nil
}

func sandboxPreMountedExecutable(path string) bool {
	for _, root := range []string{"/usr", "/bin", "/sbin", "/lib", "/lib64"} {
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
