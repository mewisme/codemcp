//go:build linux

package provision

import (
	"errors"
	"fmt"
	"os"
	"strings"
	"syscall"
)

func operatorHostPlatform() OperatorPlatform {
	for _, path := range []string{"/proc/sys/kernel/osrelease", "/proc/version"} {
		version, err := os.ReadFile(path)
		if err == nil {
			text := strings.ToLower(string(version))
			if strings.Contains(text, "microsoft") || strings.Contains(text, "wsl") {
				return PlatformWSL
			}
		}
	}
	return PlatformLinux
}

func inspectOperatorPathAliases(paths, operatorRoots []string, socketPaths ...string) error {
	all := append(append(append([]string{}, paths...), socketPaths...), operatorRoots...)
	existing := make(map[string]os.FileInfo, len(all))
	for i, path := range all {
		parts := strings.Split(strings.TrimPrefix(path, "/"), "/")
		parent := ""
		for j, part := range parts {
			parent += "/" + part
			info, err := os.Lstat(parent)
			if errors.Is(err, os.ErrNotExist) {
				break
			}
			if err != nil {
				return fmt.Errorf("%w: %w at %q", ErrUnsafePath, errOperatorAlias, parent)
			}
			if info.Mode()&os.ModeSymlink != 0 {
				return fmt.Errorf("%w: %w at %q", ErrUnsafePath, errOperatorAlias, parent)
			}
			last := j == len(parts)-1
			if !last && !info.IsDir() {
				return fmt.Errorf("%w: %w at %q", ErrUnsafePath, errOperatorAlias, parent)
			}
			if last {
				isArtifact := i >= 4 && i < len(paths)
				isSocket := len(socketPaths) == 2 && i == len(paths)+1
				if (isArtifact && !info.Mode().IsRegular()) || (isSocket && info.Mode()&os.ModeSocket == 0) ||
					(!isArtifact && !isSocket && !info.IsDir()) {
					return fmt.Errorf("%w: %w at %q", ErrUnsafePath, errOperatorAlias, parent)
				}
				if isArtifact || isSocket {
					stat, ok := info.Sys().(*syscall.Stat_t)
					if !ok || stat.Nlink != 1 {
						return fmt.Errorf("%w: %w at %q", ErrUnsafePath, errOperatorAlias, parent)
					}
				}
				existing[path] = info
			}
		}
	}
	for i, a := range all {
		for _, b := range all[i+1:] {
			if left, ok := existing[a]; ok {
				if right, ok := existing[b]; ok && os.SameFile(left, right) {
					return fmt.Errorf("%w: %w between %q and %q", ErrUnsafePath, errOperatorAlias, a, b)
				}
			}
		}
	}
	return nil
}
