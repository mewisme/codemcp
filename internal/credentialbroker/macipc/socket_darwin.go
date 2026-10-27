//go:build darwin

package macipc

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func socketParent(cfg Config) (int, error) {
	if !validConfig(cfg) {
		return -1, ErrIdentity
	}
	fd, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, ErrIdentity
	}
	for _, part := range strings.Split(strings.TrimPrefix(filepath.Dir(cfg.SocketPath), "/"), "/") {
		if part == "" || part == "." || part == ".." {
			_ = unix.Close(fd)
			return -1, ErrIdentity
		}
		next, err := unix.Openat(fd, part, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		_ = unix.Close(fd)
		if err != nil {
			return -1, ErrIdentity
		}
		fd = next
		var st unix.Stat_t
		if unix.Fstat(fd, &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFDIR || st.Uid != 0 || st.Mode&0022 != 0 ||
			credentialbroker.VerifyProtectedOperationDescriptor(fd) != nil {
			_ = unix.Close(fd)
			return -1, ErrIdentity
		}
	}
	var parent unix.Stat_t
	if unix.Fstat(fd, &parent) != nil || !trustedSocketParent(parent.Uid, parent.Gid, uint32(parent.Mode), cfg.SocketGID) {
		_ = unix.Close(fd)
		return -1, ErrIdentity
	}
	return fd, nil
}

func ServeInstalled(ctx context.Context) (result error) {
	if ctx == nil || ctx.Err() != nil || os.Getuid() != 0 || os.Geteuid() != 0 {
		return ErrIdentity
	}
	cfg, err := ReadInstalledPolicy()
	if err != nil {
		return err
	}
	server, err := NewServer(ctx, cfg)
	if err != nil {
		return err
	}
	defer server.replay.Close()
	defer clear(server.key)
	defer server.closeWorker()
	parentFD, err := socketParent(cfg)
	if err != nil {
		return err
	}
	defer unix.Close(parentFD)
	lock, err := lockHelperListener(parentFD)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := prepareHelperSocket(ctx, cfg, parentFD); err != nil {
		return err
	}
	unix.Umask(0077)
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: cfg.SocketPath, Net: "unix"})
	if err != nil {
		return err
	}
	listener.SetUnlinkOnClose(false)
	var created unix.Stat_t
	if unix.Fstatat(parentFD, filepath.Base(cfg.SocketPath), &created, unix.AT_SYMLINK_NOFOLLOW) != nil {
		listener.Close()
		return ErrIdentity
	}
	defer func() {
		listener.Close()
		result = errors.Join(result, unlinkOwnedHelperSocket(parentFD, cfg, created))
	}()
	if err := unix.Fchownat(parentFD, filepath.Base(cfg.SocketPath), 0, int(cfg.SocketGID), unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return ErrIdentity
	}
	if err := os.Chmod(cfg.SocketPath, 0660); err != nil {
		return ErrIdentity
	}
	pin, err := endpoint(cfg)
	if err != nil {
		return err
	}
	defer pin.Close()
	if pin.verify() != nil || verifyListener(listener, cfg.SocketPath) != nil || ctx.Err() != nil {
		return ErrIdentity
	}
	return server.Serve(ctx, listener)
}
