//go:build !windows

package config

import "os"

// POSIX rollback/recovery must retain the operator-private 0600 mode.
func configFileModeMatchesAtomicWrite(mode os.FileMode) bool {
	return mode.Perm() == 0600
}
