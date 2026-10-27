//go:build darwin

package worker

import (
	"errors"
	"strings"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func workerDirectoryOpenFlags() int {
	return unix.O_EVTONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC | unix.O_NONBLOCK
}

func validWorkerDirectoryLinks(n uint64) bool { return n >= 1 }

func workerStorageTrusted(fd int) error {
	if credentialbroker.VerifyProtectedOperationDescriptor(fd) != nil {
		return ErrUnsafePath
	}
	return nil
}

func leaseStorageTrusted(fd int) error { return workerStorageTrusted(fd) }

func syncWorkerLeaseFile(fd int) error {
	if err := unix.Fsync(fd); err != nil {
		return err
	}
	_, err := unix.FcntlInt(uintptr(fd), unix.F_FULLFSYNC, 0)
	return err
}

func openWorkerRootAt(parent int, name string) (int, error) {
	if name == "" || name == "." || name == ".." || strings.ContainsRune(name, '/') {
		return -1, ErrUnsafePath
	}
	fd, err := unix.Openat(parent, name, workerDirectoryOpenFlags(), 0)
	if err != nil {
		return -1, errors.Join(ErrUnsafePath, err)
	}
	var root, dir unix.Stat_t
	if unix.Fstat(parent, &dir) != nil || unix.Fstat(fd, &root) != nil || root.Dev != dir.Dev ||
		root.Mode&unix.S_IFMT != unix.S_IFDIR || workerStorageTrusted(fd) != nil {
		unix.Close(fd)
		return -1, ErrUnsafePath
	}
	return fd, nil
}
