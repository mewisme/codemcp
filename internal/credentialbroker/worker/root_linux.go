//go:build linux

package worker

import (
	"errors"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

func verifyStagingBoundary(cfg Config) error {
	fd, err := openStagingParent(cfg)
	if err == nil {
		_ = unix.Close(fd)
	}
	return err
}

func safeAncestor(st *unix.Stat_t, cfg Config) bool {
	if st.Mode&unix.S_IFMT != unix.S_IFDIR ||
		(st.Uid != 0 && st.Uid != cfg.BrokerUID && st.Uid != cfg.ControllerUID) {
		return false
	}
	if st.Mode&0022 == 0 {
		return true
	}
	return st.Uid == 0 && st.Mode&unix.S_ISVTX != 0
}

func safeStagingParent(st *unix.Stat_t, cfg Config) bool {
	return st.Mode&unix.S_IFMT == unix.S_IFDIR &&
		(st.Uid == 0 || st.Uid == cfg.BrokerUID || st.Uid == cfg.ControllerUID) &&
		st.Mode&0022 == 0
}

func openStagingParent(cfg Config) (int, error) {
	if !canonicalPath(cfg.StagingParent) || cfg.StagingParent == "/" {
		return -1, ErrUnsafePath
	}
	fd, err := unix.Open("/", unix.O_PATH|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, errors.Join(ErrUnsafePath, err)
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil || !safeAncestor(&st, cfg) {
		unix.Close(fd)
		return -1, ErrUnsafePath
	}
	for _, part := range strings.Split(strings.TrimPrefix(cfg.StagingParent, "/"), "/") {
		if part == "" || part == "." || part == ".." {
			unix.Close(fd)
			return -1, ErrUnsafePath
		}
		next, err := unix.Openat(fd, part, unix.O_PATH|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		unix.Close(fd)
		if err != nil {
			return -1, errors.Join(ErrUnsafePath, err)
		}
		fd = next
		if err := unix.Fstat(fd, &st); err != nil || !safeAncestor(&st, cfg) {
			unix.Close(fd)
			return -1, ErrUnsafePath
		}
	}
	if !safeStagingParent(&st, cfg) {
		unix.Close(fd)
		return -1, ErrUnsafePath
	}
	return fd, nil
}

func inspectRoot(root string, cfg Config, uid, gid uint32) (FileIdentity, error) {
	if !canonicalPath(root) || filepath.Dir(root) != cfg.StagingParent {
		return FileIdentity{}, ErrUnsafePath
	}
	parent, err := openStagingParent(cfg)
	if err != nil {
		return FileIdentity{}, err
	}
	defer unix.Close(parent)
	name := filepath.Base(root)
	return inspectRootAt(parent, name, uid, gid)
}

func inspectRootAt(parent int, name string, uid, gid uint32) (FileIdentity, error) {
	if !knownUnixPrincipal(uid, gid) {
		return FileIdentity{}, ErrIdentity
	}
	how := &unix.OpenHow{
		Flags:   uint64(unix.O_PATH | unix.O_NOFOLLOW | unix.O_DIRECTORY | unix.O_CLOEXEC),
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV,
	}
	fd, err := unix.Openat2(parent, name, how)
	if err != nil {
		if errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.EINVAL) {
			return FileIdentity{}, errors.Join(ErrUnsupported, err)
		}
		return FileIdentity{}, errors.Join(ErrUnsafePath, err)
	}
	defer unix.Close(fd)
	var opened, current unix.Stat_t
	if err := unix.Fstat(fd, &opened); err != nil || !privateWorkerDirectory(&opened, uid, gid) {
		return FileIdentity{}, ErrUnsafePath
	}
	if err := unix.Fstatat(parent, name, &current, unix.AT_SYMLINK_NOFOLLOW); err != nil ||
		!sameRootState(&opened, &current) {
		return FileIdentity{}, ErrUnsafePath
	}
	return FileIdentity{Device: uint64(opened.Dev), Inode: opened.Ino}, nil
}

func inspectReleaseRoot(root string, cfg Config, req Request) (FileIdentity, FileIdentity, error) {
	if !canonicalPath(root) || filepath.Dir(root) != cfg.StagingParent {
		return FileIdentity{}, FileIdentity{}, ErrUnsafePath
	}
	parent, err := openStagingParent(cfg)
	if err != nil {
		return FileIdentity{}, FileIdentity{}, err
	}
	defer unix.Close(parent)
	file, err := inspectRootAt(parent, filepath.Base(root), req.WorkerUID, req.WorkerGID)
	if err != nil {
		file, err = inspectRootAt(parent, filepath.Base(root), cfg.ControllerUID, cfg.ControllerGID)
	}
	if err != nil {
		return FileIdentity{}, FileIdentity{}, err
	}
	var stat unix.Stat_t
	if unix.Fstat(parent, &stat) != nil || stat.Dev == 0 || stat.Ino == 0 {
		return FileIdentity{}, FileIdentity{}, ErrUnsafePath
	}
	return file, FileIdentity{Device: uint64(stat.Dev), Inode: stat.Ino}, nil
}

func inspectStagingParentIdentity(cfg Config) (FileIdentity, error) {
	parent, err := openStagingParent(cfg)
	if err != nil {
		return FileIdentity{}, err
	}
	defer unix.Close(parent)
	var stat unix.Stat_t
	if unix.Fstat(parent, &stat) != nil || stat.Dev == 0 || stat.Ino == 0 {
		return FileIdentity{}, ErrUnsafePath
	}
	return FileIdentity{Device: uint64(stat.Dev), Inode: stat.Ino}, nil
}

func requireReleasedRootAbsent(root string, cfg Config, pinned FileIdentity) error {
	if !canonicalPath(root) || filepath.Dir(root) != cfg.StagingParent || pinned.Device == 0 || pinned.Inode == 0 {
		return ErrUnsafePath
	}
	parent, err := openStagingParent(cfg)
	if err != nil {
		return err
	}
	defer unix.Close(parent)
	var stat unix.Stat_t
	if unix.Fstat(parent, &stat) != nil || pinned != (FileIdentity{Device: uint64(stat.Dev), Inode: stat.Ino}) {
		return ErrLease
	}
	if err := unix.Fstatat(parent, filepath.Base(root), &stat, unix.AT_SYMLINK_NOFOLLOW); errors.Is(err, unix.ENOENT) {
		return nil
	}
	return ErrUnsafePath
}

func privateWorkerDirectory(st *unix.Stat_t, uid, gid uint32) bool {
	return st.Mode&unix.S_IFMT == unix.S_IFDIR && st.Uid == uid && st.Gid == gid &&
		st.Mode&07777 == 0700 && st.Nlink >= 2
}

func sameRootState(a, b *unix.Stat_t) bool {
	return a.Dev == b.Dev && a.Ino == b.Ino && a.Mode == b.Mode &&
		a.Uid == b.Uid && a.Gid == b.Gid && a.Nlink == b.Nlink && a.Ctim == b.Ctim
}

func inspectRootForRelease(root string, cfg Config, req Request) (FileIdentity, error) {
	file, err := inspectRoot(root, cfg, req.WorkerUID, req.WorkerGID)
	if err == nil {
		return file, nil
	}
	// A failed provisioning handoff can leave a controller-owned staging root.
	// It is still released only by the independent authority and exact lease.
	return inspectRoot(root, cfg, cfg.ControllerUID, cfg.ControllerGID)
}

func requireRootAbsent(root string, cfg Config) error {
	if !canonicalPath(root) || filepath.Dir(root) != cfg.StagingParent {
		return ErrUnsafePath
	}
	parent, err := openStagingParent(cfg)
	if err != nil {
		return err
	}
	defer unix.Close(parent)
	var st unix.Stat_t
	if err := unix.Fstatat(parent, filepath.Base(root), &st, unix.AT_SYMLINK_NOFOLLOW); errors.Is(err, unix.ENOENT) {
		return nil
	}
	return ErrUnsafePath
}
