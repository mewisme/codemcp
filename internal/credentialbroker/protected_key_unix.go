//go:build linux || darwin

package credentialbroker

import (
	"io"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

func VerifyProtectedOperationDescriptor(fd int) error {
	if !operationStorageTrusted(fd) {
		return ErrOperationDenied
	}
	return nil
}

// ReadProtectedOperationKey returns private key bytes that the caller must clear after use.
func ReadProtectedOperationKey(path string, ownerUID int) ([]byte, error) {
	if ownerUID <= 0 || uint64(ownerUID) >= uint64(^uint32(0)) || os.Getuid() != ownerUID || os.Geteuid() != ownerUID ||
		!filepath.IsAbs(path) || filepath.Clean(path) != path || path == "/" || strings.ContainsRune(path, 0) {
		return nil, ErrOperationDenied
	}
	parts := strings.Split(strings.TrimPrefix(path, "/"), "/")
	if len(parts) < 2 {
		return nil, ErrOperationDenied
	}
	// Pin every directory, including ancestors: Lstat(path) followed by
	// Open(path) would allow an ancestor-symlink swap between the two checks.
	parent, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, ErrOperationDenied
	}
	defer func() { _ = unix.Close(parent) }()
	for i, part := range parts[:len(parts)-1] {
		if part == "" || part == "." || part == ".." {
			return nil, ErrOperationDenied
		}
		var ancestor unix.Stat_t
		if unix.Fstat(parent, &ancestor) != nil || ancestor.Mode&unix.S_IFMT != unix.S_IFDIR ||
			ancestor.Mode&0022 != 0 || (ancestor.Uid != 0 && int(ancestor.Uid) != ownerUID) || !operationStorageTrusted(parent) {
			return nil, ErrOperationDenied
		}
		next, openErr := unix.Openat(parent, part, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if openErr != nil {
			return nil, ErrOperationDenied
		}
		var st unix.Stat_t
		if unix.Fstat(next, &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFDIR ||
			st.Mode&0022 != 0 || (st.Uid != 0 && int(st.Uid) != ownerUID) ||
			(i == len(parts)-2 && (int(st.Uid) != ownerUID || st.Mode&07777 != 0700)) {
			_ = unix.Close(next)
			return nil, ErrOperationDenied
		}
		_ = unix.Close(parent)
		parent = next
	}
	fd, err := unix.Openat(parent, parts[len(parts)-1], unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, ErrOperationDenied
	}
	f := os.NewFile(uintptr(fd), "broker-scope-key")
	defer f.Close()
	var before, after unix.Stat_t
	if err := unix.Fstat(fd, &before); err != nil ||
		before.Mode&unix.S_IFMT != unix.S_IFREG || before.Mode&07777 != 0400 ||
		before.Nlink != 1 || int(before.Uid) != ownerUID || before.Size != 32 {
		return nil, ErrOperationDenied
	}
	if !operationStorageTrusted(parent) || !operationStorageTrusted(fd) {
		return nil, ErrOperationDenied
	}
	key := make([]byte, 32)
	if _, err := io.ReadFull(f, key); err != nil {
		clear(key)
		return nil, ErrOperationDenied
	}
	if err := unix.Fstat(fd, &after); err != nil || before.Dev != after.Dev || before.Ino != after.Ino ||
		before.Size != after.Size || before.Mode != after.Mode || before.Uid != after.Uid || before.Gid != after.Gid || before.Nlink != after.Nlink || !operationKeyTimesEqual(before, after) {
		clear(key)
		return nil, ErrOperationDenied
	}
	var linked unix.Stat_t
	if unix.Fstatat(parent, parts[len(parts)-1], &linked, unix.AT_SYMLINK_NOFOLLOW) != nil ||
		linked.Mode&unix.S_IFMT != unix.S_IFREG || linked.Dev != before.Dev ||
		linked.Ino != before.Ino || !operationKeyTimesEqual(linked, before) || linked.Nlink != before.Nlink ||
		linked.Mode != before.Mode || linked.Uid != before.Uid || linked.Gid != before.Gid {
		clear(key)
		return nil, ErrOperationDenied
	}
	return key, nil
}
