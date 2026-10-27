//go:build linux

package worker

import (
	"errors"

	"golang.org/x/sys/unix"
)

func workerDirectoryOpenFlags() int {
	return unix.O_PATH | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC
}
func validWorkerDirectoryLinks(n uint64) bool { return n >= 2 }
func workerStorageTrusted(int) error          { return nil }
func openWorkerRootAt(parent int, name string) (int, error) {
	how := &unix.OpenHow{
		Flags:   uint64(unix.O_PATH | unix.O_NOFOLLOW | unix.O_DIRECTORY | unix.O_CLOEXEC),
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV,
	}
	fd, err := unix.Openat2(parent, name, how)
	if err != nil {
		if errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.EINVAL) {
			return -1, errors.Join(ErrUnsupported, err)
		}
		return -1, errors.Join(ErrUnsafePath, err)
	}
	return fd, nil
}
