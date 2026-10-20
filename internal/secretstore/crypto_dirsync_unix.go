//go:build !windows

package secretstore

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

func syncMasterKeyDirectories(root *os.Root, dir string) error {
	for current := dir; ; current = filepath.Dir(current) {
		before, err := root.Lstat(current)
		if err != nil {
			return fmt.Errorf("stat directory %q: %w", current, err)
		}
		if !before.IsDir() {
			return fmt.Errorf("master key directory path %q is not a directory", current)
		}
		file, err := root.Open(current)
		if err != nil {
			return fmt.Errorf("open directory %q: %w", current, err)
		}
		opened, statErr := file.Stat()
		if statErr != nil || !opened.IsDir() || !os.SameFile(before, opened) {
			_ = file.Close()
			return fmt.Errorf("master key directory %q changed while opening: %w", current, errors.Join(statErr, errors.New("directory identity mismatch")))
		}
		if err := errors.Join(file.Sync(), file.Close()); err != nil {
			return fmt.Errorf("sync directory %q: %w", current, err)
		}
		after, err := root.Lstat(current)
		if err != nil || !after.IsDir() || !os.SameFile(before, after) {
			return fmt.Errorf("master key directory %q changed during sync: %w", current, errors.Join(err, errors.New("directory identity mismatch")))
		}
		if current == "." {
			return nil
		}
	}
}
