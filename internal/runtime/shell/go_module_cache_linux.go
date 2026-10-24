//go:build linux

package shell

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// The service operator may explicitly provision a verified, immutable Go
// module cache outside the agent workspace. This environment setting is read
// from the trusted service process, never from agent-owned command.Env.
// It names a dedicated sanitized staging directory, NOT a general-purpose
// host GOPATH or application cache. Downloads and `go mod verify` run in the
// trusted operator context before the stage is marked ready.
const operatorGoModuleCacheEnv = "CM_AGENT_GO_MODCACHE_STAGING"

const operatorGoModuleCacheReady = ".codemcp-go-modcache-ready"
const operatorGoModuleCacheSignature = "codemcp-go-modcache-v1\n"

func appendSandboxGoModuleCacheMount(args []string, workspaceRoot string) ([]string, error) {
	configured := strings.TrimSpace(os.Getenv(operatorGoModuleCacheEnv))
	if configured == "" {
		return args, nil
	}
	source, err := validateOperatorGoModuleCache(configured, workspaceRoot)
	if err != nil {
		return nil, fmt.Errorf("%w: operator Go module cache is unavailable: %v", ErrAgentShellIsolationUnavailable, err)
	}
	// /tmp is a private writable scratch bind; only this exact subtree is
	// overmounted readonly, never the host GOPATH, HOME or .cm directory.
	return append(args, "--ro-bind", source, "/tmp/go/pkg/mod"), nil
}

func validateOperatorGoModuleCache(source, workspaceRoot string) (string, error) {
	if !filepath.IsAbs(source) || filepath.Clean(source) != source {
		return "", errors.New("module cache source must be a clean absolute path")
	}
	resolved, err := filepath.EvalSymlinks(source)
	if err != nil || resolved != source {
		return "", errors.New("module cache source must exist without symlinked components")
	}
	if sandboxForbiddenExecutablePath(resolved) || sandboxPathWithin(workspaceRoot, resolved) || sandboxPathWithin(resolved, workspaceRoot) {
		return "", errors.New("module cache source overlaps a protected or writable workspace root")
	}
	info, err := os.Lstat(resolved)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || info.Mode().Perm()&0022 != 0 {
		return "", errors.New("module cache source is missing, not a directory, or group/world writable")
	}
	if stat, ok := info.Sys().(*syscall.Stat_t); ok && stat.Uid != 0 && stat.Uid != uint32(os.Geteuid()) {
		return "", errors.New("module cache source is not owned by the service operator")
	}
	// Go's module downloader writes this metadata tree when it has populated
	// the cache. A generic directory must never be interpreted as a cache.
	marker := filepath.Join(resolved, "cache", "download")
	markerInfo, err := os.Lstat(marker)
	markerResolved, markerErr := filepath.EvalSymlinks(marker)
	if err != nil || markerErr != nil || markerResolved != marker || !markerInfo.IsDir() || markerInfo.Mode()&os.ModeSymlink != 0 {
		return "", errors.New("module cache source has no trusted Go download metadata tree")
	}
	readyPath := filepath.Join(resolved, operatorGoModuleCacheReady)
	readyInfo, err := os.Lstat(readyPath)
	if err != nil || !readyInfo.Mode().IsRegular() || readyInfo.Size() > 128 {
		return "", errors.New("module cache stage readiness marker is missing or invalid")
	}
	ready, err := os.ReadFile(readyPath)
	if err != nil || string(ready) != operatorGoModuleCacheSignature {
		return "", errors.New("module cache stage is not explicitly finalized by the operator")
	}
	const maxEntries = 250000
	const maxBytes int64 = 2 << 30
	entries, bytes := 0, int64(0)
	err = filepath.WalkDir(resolved, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		// A staging directory is not a general host filesystem export. Even
		// if an operator accidentally copies credentials into it, do not
		// expose protected directories to every managed agent.
		if path != resolved && sandboxForbiddenExecutablePath(path) {
			return errors.New("go module stage contains a protected host path")
		}
		entries++
		if entries > maxEntries {
			return errors.New("go module stage exceeds file count budget")
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return errors.New("go module stage contains a symlink")
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if !info.IsDir() && !info.Mode().IsRegular() {
			return errors.New("go module stage contains a special file")
		}
		if info.Mode().Perm()&0022 != 0 {
			return errors.New("go module stage contains a group/world writable entry")
		}
		if stat, ok := info.Sys().(*syscall.Stat_t); ok && stat.Uid != 0 && stat.Uid != uint32(os.Geteuid()) {
			return errors.New("go module stage contains a file owned by another account")
		}
		if info.Mode().IsRegular() {
			if stat, ok := info.Sys().(*syscall.Stat_t); ok && stat.Nlink != 1 {
				return errors.New("go module stage contains a hardlinked file")
			}
			bytes += info.Size()
			if bytes > maxBytes {
				return errors.New("go module stage exceeds total byte budget")
			}
		}
		return nil
	})
	if err != nil {
		return "", fmt.Errorf("invalid Go module staging tree: %w", err)
	}
	return resolved, nil
}
