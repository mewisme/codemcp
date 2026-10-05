//go:build linux

package desktoptransport

import (
	"errors"
	"net"
	"os"
	"strings"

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
		cred    *unix.Ucred
		credErr error
	)
	if err := raw.Control(func(fd uintptr) {
		cred, credErr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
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

func wslLoopbackSupported() bool {
	return strings.TrimSpace(os.Getenv("WSL_DISTRO_NAME")) != "" ||
		strings.TrimSpace(os.Getenv("WSL_INTEROP")) != ""
}
