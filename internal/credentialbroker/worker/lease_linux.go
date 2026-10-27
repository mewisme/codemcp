//go:build linux

package worker

import (
	"context"
	"os"
	"runtime"
	"syscall"

	"golang.org/x/sys/unix"
)

func syncWorkerLeaseFile(fd int) error { return unix.Fsync(fd) }

func leaseStorageTrusted(fd int) error {
	var fs unix.Statfs_t
	if unix.Fstatfs(fd, &fs) != nil || !leaseFilesystemAllowed(int64(fs.Type)) {
		return ErrUnsafePath
	}
	return nil
}

func leaseFilesystemAllowed(kind int64) bool {
	switch uint32(kind) {
	case 0x01021997, 0x65735546, 0x6969, 0xff534d42, 0x517b, 0x5346544e:
		return false
	default:
		return true
	}
}

func withActiveLinuxLease(ctx context.Context, cfg Config, lease RootLease, fn func() error) error {
	return withLinuxOperationLease(ctx, cfg, lease, OperationVerify, fn)
}

func withLinuxOperationLease(ctx context.Context, cfg Config, lease RootLease, operation Operation, fn func() error) error {
	if fn == nil {
		return ErrLease
	}
	return withUnixOperationLease(ctx, cfg, lease, operation, func(leaseRecord) error { return fn() })
}

func currentLinuxFilesystemID(number uintptr) (uint32, error) {
	id, _, errno := syscall.RawSyscall(number, ^uintptr(0), 0, 0)
	if errno != 0 {
		return 0, errno
	}
	return uint32(id), nil
}

func withBrokerLeaseFileIdentity(cfg Config, fn func() error) error {
	if fn == nil || cfg.BrokerUID == 0 || cfg.BrokerGID == 0 {
		return ErrIdentity
	}
	if os.Geteuid() == int(cfg.BrokerUID) && os.Getegid() == int(cfg.BrokerGID) {
		uid, uidErr := currentLinuxFilesystemID(unix.SYS_SETFSUID)
		gid, gidErr := currentLinuxFilesystemID(unix.SYS_SETFSGID)
		if uidErr != nil || gidErr != nil || uid != cfg.BrokerUID || gid != cfg.BrokerGID {
			return ErrIdentity
		}
		return fn()
	}
	if os.Geteuid() != 0 || os.Getegid() != 0 {
		return ErrIdentity
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	uid, uidErr := currentLinuxFilesystemID(unix.SYS_SETFSUID)
	gid, gidErr := currentLinuxFilesystemID(unix.SYS_SETFSGID)
	if uidErr != nil || gidErr != nil || uid != 0 || gid != 0 {
		return ErrIdentity
	}
	// Never return the helper's OS thread to the runtime with altered file credentials.
	defer func() {
		_ = unix.Setfsuid(0)
		_ = unix.Setfsgid(0)
		u, ue := currentLinuxFilesystemID(unix.SYS_SETFSUID)
		g, ge := currentLinuxFilesystemID(unix.SYS_SETFSGID)
		if ue != nil || ge != nil || u != 0 || g != 0 {
			os.Exit(1)
		}
	}()
	if unix.Setfsgid(int(cfg.BrokerGID)) != nil || unix.Setfsuid(int(cfg.BrokerUID)) != nil {
		return ErrIdentity
	}
	uid, uidErr = currentLinuxFilesystemID(unix.SYS_SETFSUID)
	gid, gidErr = currentLinuxFilesystemID(unix.SYS_SETFSGID)
	if uidErr != nil || gidErr != nil || uid != cfg.BrokerUID || gid != cfg.BrokerGID {
		return ErrIdentity
	}
	return fn()
}
