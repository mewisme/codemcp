//go:build linux || darwin

package worker

import (
	"context"
	"errors"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

func releaseUnixRoot(ctx context.Context, cfg Config, lease RootLease, store *rootCleanupStore, openRoot func(RootLease, uint32, uint32) (int, int, error), openChild func(int, string) (int, error)) error {
	if store == nil {
		return ErrUnprovisioned
	}
	parentIdentity, err := inspectStagingParentIdentity(cfg)
	if err != nil {
		return err
	}
	return store.withLocked(ctx, lease, parentIdentity, func(tx *cleanupTransaction) error {
		if tx.record.Completed {
			return requireReleasedRootAbsent(lease.Request.Root, cfg, parentIdentity)
		}
		if requireReleasedRootAbsent(lease.Request.Root, cfg, parentIdentity) == nil {
			parent, err := openStagingParent(cfg)
			if err != nil {
				return err
			}
			defer unix.Close(parent)
			if err := syncCleanupParent(parent, store.uid, tx.name); err != nil {
				return err
			}
			return tx.complete()
		}
		parent, root, err := openRoot(lease, lease.Request.WorkerUID, lease.Request.WorkerGID)
		if err != nil {
			parent, root, err = openRoot(lease, cfg.ControllerUID, cfg.ControllerGID)
		}
		if err != nil {
			return err
		}
		defer unix.Close(parent)
		defer unix.Close(root)
		var parentStat unix.Stat_t
		if unix.Fstat(parent, &parentStat) != nil || (FileIdentity{Device: uint64(parentStat.Dev), Inode: parentStat.Ino}) != parentIdentity {
			return ErrLease
		}
		cleaner := unixRootCleaner{controllerUID: cfg.ControllerUID, controllerGID: cfg.ControllerGID, workerUID: lease.Request.WorkerUID,
			device: lease.File.Device, openChild: openChild, authorizeSeal: tx.authorizeSeal}
		remaining := 100000
		if err := cleaner.removeContents(ctx, root, 0, &remaining); err != nil {
			return err
		}
		if err := requireReleasedRootLinked(parent, cfg, lease); err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := unix.Unlinkat(parent, filepath.Base(lease.Request.Root), unix.AT_REMOVEDIR); err != nil {
			return errors.Join(ErrUnsafePath, err)
		}
		if err := syncCleanupParent(parent, store.uid, tx.name); err != nil {
			return err
		}
		return tx.complete()
	})
}

func requireReleasedRootLinked(parent int, cfg Config, lease RootLease) error {
	var linked unix.Stat_t
	if unix.Fstatat(parent, filepath.Base(lease.Request.Root), &linked, unix.AT_SYMLINK_NOFOLLOW) != nil ||
		uint64(linked.Dev) != lease.File.Device || linked.Ino != lease.File.Inode ||
		!privateWorkerDirectory(&linked, cfg.ControllerUID, cfg.ControllerGID) {
		return ErrUnsafePath
	}
	return nil
}

func syncCleanupParent(parent int, owner uint32, journal string) (err error) {
	dir, err := unix.Openat(parent, ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	defer unix.Close(dir)
	var expected, current unix.Stat_t
	if unix.Fstat(parent, &expected) != nil || unix.Fstat(dir, &current) != nil || expected.Dev != current.Dev || expected.Ino != current.Ino {
		return ErrLease
	}
	identity := strings.TrimSuffix(strings.TrimPrefix(journal, ".cleanup-"), ".json")
	if !lowerHex(identity, 64) {
		return ErrLease
	}
	name := ".cleanup-sync-" + identity
	fd, err := unix.Openat(dir, name, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0600)
	if errors.Is(err, unix.EEXIST) {
		fd, err = unix.Openat(dir, name, unix.O_WRONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	}
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, unix.Close(fd)) }()
	var st unix.Stat_t
	if unix.Fstat(fd, &st) != nil || st.Uid != owner || st.Nlink != 1 || st.Mode&unix.S_IFMT != unix.S_IFREG || st.Mode&07777 != 0600 || st.Size != 0 || st.Dev != expected.Dev {
		return ErrLease
	}
	if err = unix.Fsync(dir); err != nil {
		return err
	}
	if err = syncWorkerLeaseFile(fd); err != nil {
		return err
	}
	if err = unix.Unlinkat(dir, name, 0); err != nil {
		return err
	}
	if err = unix.Fsync(dir); err != nil {
		return err
	}
	return syncWorkerLeaseFile(fd)
}
