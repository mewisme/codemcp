//go:build linux

package shell

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

func discoverSandboxExecutablePaths(inherited []string, workspaceRoot string) ([]string, []string, error) {
	workspace, err := filepath.EvalSymlinks(workspaceRoot)
	if err != nil || !filepath.IsAbs(workspace) {
		return nil, nil, errors.New("invalid sandbox workspace root")
	}
	home, _ := os.UserHomeDir()
	protected := []string{"/etc", "/proc", "/sys", "/dev", "/run", "/var", "/root"}
	if home != "" {
		protected = append(protected, filepath.Join(home, ".cm"), filepath.Join(home, ".config"), filepath.Join(home, ".ssh"))
	}
	forbidden := map[string]bool{
		".cm": true, ".config": true, ".ssh": true, ".gnupg": true,
		".aws": true, ".azure": true, ".kube": true, ".docker": true,
		".local/state": true,
	}
	within := func(root, path string) bool {
		rel, err := filepath.Rel(root, path)
		return err == nil && (rel == "." || rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
	}
	eligible := func(path string) bool {
		if !filepath.IsAbs(path) || path == "/" {
			return false
		}
		path = filepath.Clean(path)
		for _, root := range protected {
			if within(root, path) {
				return false
			}
		}
		if home != "" && path == filepath.Clean(home) {
			return false
		}
		parts := strings.Split(strings.Trim(path, string(filepath.Separator)), string(filepath.Separator))
		for i, part := range parts {
			if forbidden[part] {
				return false
			}
			if i > 0 && parts[i-1] == ".local" && (part == "share" || part == "state") {
				return false
			}
		}
		return true
	}
	directories := make(map[string]struct{})
	executables := make(map[string]struct{})
	orderedDirs := []string{}
	orderedFiles := []string{}
	addDir := func(path string) {
		if _, present := directories[path]; !present {
			directories[path] = struct{}{}
			orderedDirs = append(orderedDirs, path)
		}
	}
	addFile := func(path string) {
		if _, present := executables[path]; !present {
			executables[path] = struct{}{}
			orderedFiles = append(orderedFiles, path)
		}
	}
	for _, inheritedEntry := range inherited {
		var candidates []string
		if name, value, ok := strings.Cut(inheritedEntry, "="); ok {
			if name != "PATH" {
				continue
			}
			candidates = filepath.SplitList(value)
		} else {
			candidates = []string{inheritedEntry}
		}
		for _, raw := range candidates {
			if !filepath.IsAbs(raw) || !eligible(raw) {
				continue
			}
			dir, err := filepath.EvalSymlinks(filepath.Clean(raw))
			if err != nil || !eligible(dir) {
				continue
			}
			info, err := os.Stat(dir)
			if err != nil || !info.IsDir() || info.Mode().Perm()&0002 != 0 {
				continue
			}
			// Already read-only mounted system roots need no per-file discovery.
			if within("/usr", dir) || within("/bin", dir) || within("/sbin", dir) ||
				within("/lib", dir) || within("/lib64", dir) || within("/opt", dir) {
				addDir(dir)
				continue
			}
			entries, err := os.ReadDir(dir)
			if err != nil {
				continue
			}
			addDir(dir)
			for _, entry := range entries {
				original := filepath.Join(dir, entry.Name())
				if !eligible(original) {
					continue
				}
				resolved, err := filepath.EvalSymlinks(original)
				if err != nil || !eligible(resolved) {
					continue
				}
				info, err := os.Stat(resolved)
				if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0111 == 0 {
					continue
				}
				// Preserve both the invoked alias and its resolved target. Binding
				// the resolved file alone would break tools reached through PATH links.
				addFile(original)
				addFile(resolved)
			}
		}
	}
	return orderedDirs, orderedFiles, nil
}
