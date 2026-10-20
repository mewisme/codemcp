package secretstore

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

func syncMasterKeyDirectories(root *os.Root, dir string) error {
	// Windows does not provide a portable directory metadata flush; the staged key file is synced before linking.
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
		if err := errors.Join(statErr, file.Close()); err != nil {
			return fmt.Errorf("inspect directory %q: %w", current, err)
		}
		if !opened.IsDir() || !os.SameFile(before, opened) {
			return fmt.Errorf("master key directory %q changed while opening", current)
		}
		after, err := root.Lstat(current)
		if err != nil || !after.IsDir() || !os.SameFile(before, after) {
			return fmt.Errorf("master key directory %q changed during verification: %w", current, errors.Join(err, errors.New("directory identity mismatch")))
		}
		if current == "." {
			return nil
		}
	}
}
