//go:build !windows

package config

import "os"

// syncConfigDirectory persists the rename of config and credential metadata
// after the new file's contents have already been synced.
func syncConfigDirectory(root *os.Root) error {
	directory, err := root.Open(".")
	if err != nil {
		return err
	}
	if err := directory.Sync(); err != nil {
		_ = directory.Close()
		return err
	}
	return directory.Close()
}
