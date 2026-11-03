//go:build windows

package config

import "os"

// Atomic replacement and file Sync are used on Windows. Syncing a directory
// handle is not supported by Go's portable os.Root interface on Windows;
// installed Windows runtime recovery tests must cover interrupted writes.
func syncConfigDirectory(_ *os.Root) error {
	return nil
}
