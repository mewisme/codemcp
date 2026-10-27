//go:build linux

package worker

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/unix"
)

func (s *LinuxHelperServer) ListenAndServe(ctx context.Context, path string) error {
	if s == nil || ctx == nil || ctx.Err() != nil {
		return ErrUnprovisioned
	}
	if err := linuxHelperPrivileges(); err != nil {
		return err
	}
	parent, identity, err := helperSocketParentFD(path, s.config.BrokerGID)
	if err != nil {
		return err
	}
	defer unix.Close(parent)
	lock, err := lockHelperListenerAt(parent, filepath.Base(path))
	if err != nil {
		return err
	}
	defer lock.Close()
	pinned, err := helperSocketIdentity(path, s.config.BrokerGID, false)
	if err != nil || pinned.parent != identity {
		return ErrIdentity
	}
	if pinned.socket != (FileIdentity{}) {
		if err := requireHelperSocketStopped(ctx, path); err != nil {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err := unlinkPinnedHelperSocket(parent, pinned, s.config.BrokerGID); err != nil {
			return err
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	listener, err := NewLinuxHelperListener(path, s.config.BrokerGID)
	if err != nil {
		return err
	}
	defer listener.Close()
	created, err := helperSocketIdentity(path, s.config.BrokerGID, true)
	if err != nil || created.parent != identity {
		return ErrIdentity
	}
	return s.ServeListener(ctx, listener, path)
}

func lockHelperListenerAt(parent int, socketName string) (*os.File, error) {
	if socketName == "" || socketName == "." || socketName == ".." || filepath.Base(socketName) != socketName {
		return nil, ErrUnsafePath
	}
	var directory unix.Stat_t
	if unix.Fstat(parent, &directory) != nil || directory.Mode&unix.S_IFMT != unix.S_IFDIR {
		return nil, ErrIdentity
	}
	name := "." + socketName + ".lock"
	fd, err := unix.Openat(parent, name, unix.O_CREAT|unix.O_RDWR|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0600)
	if err != nil {
		return nil, errors.Join(ErrIdentity, err)
	}
	file := os.NewFile(uintptr(fd), "worker-helper-listener-lock")
	check := func() bool {
		var opened, linked unix.Stat_t
		return unix.Fstat(fd, &opened) == nil &&
			opened.Mode&unix.S_IFMT == unix.S_IFREG && opened.Mode&07777 == 0600 &&
			opened.Uid == directory.Uid && opened.Nlink == 1 &&
			unix.Fstatat(parent, name, &linked, unix.AT_SYMLINK_NOFOLLOW) == nil && sameLeaseFile(&opened, &linked)
	}
	if !check() {
		file.Close()
		return nil, ErrIdentity
	}
	if err := unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB); err != nil {
		file.Close()
		return nil, errors.Join(ErrIdentity, err)
	}
	if !check() {
		file.Close()
		return nil, ErrIdentity
	}
	// Keep the inode across restarts: unlinking a held lock admits a second owner.
	return file, nil
}

func requireHelperSocketStopped(ctx context.Context, path string) error {
	if ctx == nil || ctx.Err() != nil {
		return ErrGrant
	}
	probe, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancel()
	conn, err := (&net.Dialer{}).DialContext(probe, "unixpacket", path)
	if err == nil {
		conn.Close()
		return ErrIdentity
	}
	if ctx.Err() != nil || !errors.Is(err, unix.ECONNREFUSED) {
		return errors.Join(ErrIdentity, err)
	}
	return nil
}
