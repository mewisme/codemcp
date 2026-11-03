package config

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"go.mewis.me/codemcp/internal/oslock"
)

// RootTransactionLockPath resolves the stable companion lock shared by
// configuration mutations and destructive root lifecycle operations. The
// lock sits outside the managed root so deleting a root cannot replace it.
func RootTransactionLockPath(root string) (string, error) {
	if strings.TrimSpace(root) == "" {
		return "", errors.New("configuration root is required for locking")
	}
	absolute, err := filepath.Abs(root)
	if err != nil {
		return "", fmt.Errorf("resolve configuration root for locking: %w", err)
	}
	absolute = filepath.Clean(absolute)
	if filepath.Dir(absolute) == absolute {
		return "", fmt.Errorf("refusing to lock filesystem root: %s", root)
	}
	parent := filepath.Dir(absolute)
	if err := os.MkdirAll(parent, 0700); err != nil {
		return "", fmt.Errorf("prepare configuration lock directory: %w", err)
	}
	parent, err = filepath.EvalSymlinks(parent)
	if err != nil {
		return "", fmt.Errorf("resolve configuration lock directory: %w", err)
	}
	identity := filepath.Join(parent, filepath.Base(absolute))
	if runtime.GOOS == "windows" {
		identity = strings.ToLower(identity)
	}
	digest := sha256.Sum256([]byte(identity))
	return filepath.Join(parent, fmt.Sprintf(".config-setting-%x.lock", digest[:16])), nil
}

func ValidateRootTransactionLockFile(path string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("inspect configuration lock: %w", err)
	}
	if !info.Mode().IsRegular() || (runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0) {
		return fmt.Errorf("refusing unsafe configuration lock file: %s", path)
	}
	return nil
}

// WithRootTransaction serializes the callback across CodeMCP CLI, Desktop,
// runtime and native Go config mutation clients sharing the same root. Callers
// must not nest it; a lock spans the entire read/verify/write operation.
func WithRootTransaction(root string, run func() error) error {
	if run == nil {
		return errors.New("configuration transaction callback is required")
	}
	path, err := RootTransactionLockPath(root)
	if err != nil {
		return err
	}
	if err := ValidateRootTransactionLockFile(path); err != nil {
		return err
	}
	lock, err := oslock.Acquire(path, oslock.Exclusive)
	if err != nil {
		return fmt.Errorf("lock configuration mutation: %w", err)
	}
	defer lock.Release()
	if err := ValidateRootTransactionLockFile(path); err != nil {
		return err
	}
	same, err := lock.SameFile(path)
	if err != nil {
		return fmt.Errorf("verify configuration lock identity: %w", err)
	}
	if !same {
		return fmt.Errorf("configuration lock identity changed: %s", path)
	}
	return run()
}
