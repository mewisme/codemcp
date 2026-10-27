//go:build darwin

package macipc

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

const listenerLockName = "helper-listener.lock"

func lockHelperListener(parent int) (*os.File, error) {
	fd, err := unix.Openat(parent, listenerLockName, unix.O_RDWR|unix.O_CREAT|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0600)
	if err != nil {
		return nil, ErrIdentity
	}
	file := os.NewFile(uintptr(fd), "mac-helper-listener-lock")
	check := func() bool {
		var opened, linked unix.Stat_t
		return unix.Fstat(fd, &opened) == nil && opened.Mode&unix.S_IFMT == unix.S_IFREG && opened.Mode&07777 == 0600 &&
			opened.Uid == 0 && opened.Gid == 0 && opened.Nlink == 1 && opened.Size == 0 &&
			unix.Fstatat(parent, listenerLockName, &linked, unix.AT_SYMLINK_NOFOLLOW) == nil &&
			sameFile(opened, linked) && opened.Mode == linked.Mode && opened.Uid == linked.Uid && opened.Gid == linked.Gid &&
			credentialbroker.VerifyProtectedOperationDescriptor(fd) == nil
	}
	if !check() || unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB) != nil || !check() {
		file.Close()
		return nil, ErrIdentity
	}
	return file, nil
}

func prepareHelperSocket(ctx context.Context, cfg Config, parent int) error {
	var before unix.Stat_t
	err := unix.Fstatat(parent, filepath.Base(cfg.SocketPath), &before, unix.AT_SYMLINK_NOFOLLOW)
	if errors.Is(err, unix.ENOENT) {
		return nil
	}
	if err != nil {
		return ErrIdentity
	}
	pin, err := endpoint(cfg)
	if err != nil || !sameFile(pin.file, before) {
		if pin != nil {
			pin.Close()
		}
		return ErrIdentity
	}
	defer pin.Close()
	probe, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancel()
	conn, err := (&net.Dialer{}).DialContext(probe, "unix", cfg.SocketPath)
	if err == nil {
		conn.Close()
		return ErrIdentity
	}
	if ctx.Err() != nil || !errors.Is(err, unix.ECONNREFUSED) || pin.verify() != nil {
		return ErrIdentity
	}
	return unlinkOwnedHelperSocket(parent, cfg, before)
}

func unlinkOwnedHelperSocket(parent int, cfg Config, expected unix.Stat_t) error {
	var dir, current unix.Stat_t
	if unix.Fstat(parent, &dir) != nil || !trustedSocketParent(dir.Uid, dir.Gid, uint32(dir.Mode), cfg.SocketGID) ||
		credentialbroker.VerifyProtectedOperationDescriptor(parent) != nil {
		return ErrIdentity
	}
	err := unix.Fstatat(parent, filepath.Base(cfg.SocketPath), &current, unix.AT_SYMLINK_NOFOLLOW)
	if errors.Is(err, unix.ENOENT) {
		return nil
	}
	if err != nil || !sameFile(expected, current) || current.Mode&unix.S_IFMT != unix.S_IFSOCK || current.Uid != 0 ||
		current.Nlink != 1 || current.Gid != 0 && current.Gid != cfg.SocketGID ||
		current.Mode&0007 != 0 || current.Mode&07000 != 0 {
		return ErrIdentity
	}
	if unix.Unlinkat(parent, filepath.Base(cfg.SocketPath), 0) != nil {
		return ErrIdentity
	}
	return nil
}
