//go:build linux

package credentialbroker

import (
	"golang.org/x/sys/unix"
	"net"
)

func checkPeer(conn *net.UnixConn, expectedUID int) error {
	raw, err := conn.SyscallConn()
	if err != nil {
		return err
	}
	var uid uint32
	var socketErr error
	if err := raw.Control(func(fd uintptr) {
		var cred *unix.Ucred
		cred, socketErr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
		if socketErr == nil {
			uid = cred.Uid
		}
	}); err != nil {
		return err
	}
	if socketErr != nil {
		return socketErr
	}
	if int(uid) != expectedUID {
		return ErrIdentity
	}
	return nil
}
