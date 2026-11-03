//go:build windows

package config

import "os"

// Go reports 0666 for writable Windows files even when their owner-only
// access is enforced by an ACL. POSIX 0600 is not an effective Windows ACL
// test, so do not reject correct rollback solely because of the mode bits.
// File identity and data equality are checked separately before compensation.
func configFileModeMatchesAtomicWrite(mode os.FileMode) bool {
	return mode.Perm() == 0666 || mode.Perm() == 0600
}
