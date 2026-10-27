//go:build linux

package worker

import (
	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

type LinuxController = UnixController

func NewLinuxController(cfg credentialbroker.Config, gid uint32, path string) (*LinuxController, error) {
	return NewUnixController(cfg, gid, path)
}
func verifyLinuxControllerIdentity(uid int, gid uint32, socketGID int) error {
	return verifyUnixControllerIdentity(uid, gid, socketGID)
}
func controllerCapabilitiesVerified() error {
	header := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	var caps [2]unix.CapUserData
	if unix.Capget(&header, &caps[0]) != nil {
		return ErrIdentity
	}
	for _, item := range caps {
		if item.Effective != 0 || item.Permitted != 0 || item.Inheritable != 0 {
			return ErrIdentity
		}
	}
	return nil
}
