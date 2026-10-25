//go:build linux

package worker

import (
	"golang.org/x/sys/unix"
)

func verifyServiceIdentity(cfg Config) error {
	if err := verifyUnixServiceIdentity(cfg); err != nil {
		return err
	}
	header := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	var capabilities [2]unix.CapUserData
	if err := unix.Capget(&header, &capabilities[0]); err != nil {
		return ErrIdentity
	}
	for _, capability := range capabilities {
		if capability.Effective != 0 || capability.Permitted != 0 || capability.Inheritable != 0 {
			return ErrIdentity
		}
	}
	return nil
}
