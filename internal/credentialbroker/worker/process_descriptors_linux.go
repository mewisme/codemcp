//go:build linux

package worker

import (
	"errors"
	"io"
	"os"
	"strconv"

	"golang.org/x/sys/unix"
)

func verifyProcessDescriptorFlags() error {
	directory, err := os.Open("/proc/self/fd")
	if err != nil {
		return ErrIdentity
	}
	defer directory.Close()
	names, err := directory.Readdirnames(65537)
	if err != nil && !errors.Is(err, io.EOF) || len(names) > 65536 {
		return ErrIdentity
	}
	for _, name := range names {
		fd, err := strconv.Atoi(name)
		if err != nil || fd < 0 {
			return ErrIdentity
		}
		if fd < 3 {
			continue
		}
		flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0)
		if errors.Is(err, unix.EBADF) {
			continue
		}
		if err != nil || flags&unix.FD_CLOEXEC == 0 {
			return ErrIdentity
		}
	}
	return nil
}
