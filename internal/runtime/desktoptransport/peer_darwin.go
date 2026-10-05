//go:build darwin

package desktoptransport

import (
	"errors"
	"net"
	"os"

	"golang.org/x/sys/unix"
)

func validateUnixPeer(conn net.Conn) error {
	unixConn, ok := conn.(*net.UnixConn)
	if !ok {
		return errors.New("desktop unix transport requires a unix connection")
	}
	raw, err := unixConn.SyscallConn()
	if err != nil {
		return err
	}
	var (
		cred    *unix.Xucred
		credErr error
	)
	if err := raw.Control(func(fd uintptr) {
		cred, credErr = unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
	}); err != nil {
		return err
	}
	if credErr != nil {
		return credErr
	}
	if cred == nil || int(cred.Uid) != os.Getuid() {
		return errors.New("desktop unix peer is not owned by the current user")
	}
	return nil
}

func wslLoopbackSupported() bool { return false }
