package testutil

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
)

const projectTempRoot = ".cm/tmp"

func MkdirTemp(pattern string) (string, error) {
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			base := filepath.Join(dir, projectTempRoot)
			if err := os.MkdirAll(base, 0700); err != nil {
				return "", err
			}
			return os.MkdirTemp(base, pattern)
		} else if !os.IsNotExist(err) {
			return "", err
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", fmt.Errorf("cannot find project root for test temporary directory")
		}
		dir = parent
	}
}

// RemoveAll restores directory permissions before removing a test fixture.
// Security tests deliberately chmod fixture roots read-only; plain
// os.RemoveAll can then leave stale entries under the project temp root.
func RemoveAll(path string) error {
	err := filepath.WalkDir(path, func(current string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			return os.Chmod(current, 0700)
		}
		return nil
	})
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	return os.RemoveAll(path)
}
