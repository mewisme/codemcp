//go:build linux

package linuxbackend

import (
	"context"
	"errors"
	"os"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker/osprovision"
)

func repairStageName(name string) string {
	return "." + name + ".codemcp-repair-backup"
}

func (b *Backend) repairUnit(ctx context.Context, r osprovision.Resource, data []byte) error {
	before, err := b.inspect(r)
	if err != nil {
		return err
	}
	if !before.Exists || !before.OperatorOwned {
		return osprovision.ErrUnsafe
	}
	parent, name, _, err := b.parent(r.Name, false)
	if err != nil {
		return err
	}
	defer unix.Close(parent)
	original, err := child(parent, name, unix.O_RDONLY)
	if err != nil {
		return err
	}
	defer unix.Close(original)
	identity, err := b.ownedCurrent(parent, name, r, original)
	if err != nil {
		return err
	}
	previous, exists, err := b.readStamp(parent, name)
	if err != nil || !exists {
		return osprovision.ErrUnsafe
	}
	if previous.Digest == r.Digest {
		return nil
	}
	var pending unix.Stat_t
	if err := unix.Fstatat(parent, repairStageName(name), &pending, unix.AT_SYMLINK_NOFOLLOW); err == nil || !errors.Is(err, unix.ENOENT) {
		return osprovision.ErrUnsafe
	}
	if err := b.beginRepairIntent(parent, name, r, previous); err != nil {
		return err
	}
	if err := b.stageRepairUnit(parent, name, data); err != nil {
		return err
	}
	if err := b.verifyInode(parent, name, identity); err != nil {
		return err
	}
	if err := unix.Renameat2(parent, repairStageName(name), parent, name, unix.RENAME_EXCHANGE); err != nil {
		return err
	}
	if err := unix.Fsync(parent); err != nil {
		return err
	}
	return b.replayRepair(ctx, parent, name, r, previous)
}

func (b *Backend) stageRepairUnit(parent int, name string, data []byte) error {
	stage := repairStageName(name)
	fd, err := unix.Openat(parent, stage, unix.O_CREAT|unix.O_EXCL|unix.O_WRONLY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0600)
	if err != nil {
		return osprovision.ErrUnsafe
	}
	f := os.NewFile(uintptr(fd), "repair-stage")
	_, err = f.Write(data)
	if err == nil {
		err = f.Chown(b.rootUID, b.rootGID)
	}
	if err == nil {
		err = f.Chmod(0644)
	}
	if err == nil {
		err = f.Sync()
	}
	if closed := f.Close(); err == nil {
		err = closed
	}
	if err != nil {
		return err
	}
	return unix.Fsync(parent)
}

func (b *Backend) replayRepair(ctx context.Context, parent int, name string, r osprovision.Resource, previous ownership) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if previous.Kind != osprovision.Unit || previous.Name != r.Name || previous.UID != b.rootUID ||
		previous.GID != b.rootGID || previous.Mode != 0644 || len(previous.Digest) != 64 {
		return osprovision.ErrUnsafe
	}
	observed, err := b.inspect(r)
	if err != nil || !observed.Exists {
		return osprovision.ErrUnsafe
	}
	saved, exists, err := b.readStamp(parent, name)
	if err != nil || !exists {
		return osprovision.ErrUnsafe
	}
	oldCurrent := observed.OperatorOwned && observed.Digest == previous.Digest && saved == previous
	backupName := repairStageName(name)
	fd, err := child(parent, backupName, unix.O_RDONLY)
	if errors.Is(err, unix.ENOENT) {
		if oldCurrent || observed.OperatorOwned && observed.Digest == r.Digest && saved.Digest == r.Digest {
			return b.clearIntent(parent, name)
		}
		return osprovision.ErrUnsafe
	}
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	var backup unix.Stat_t
	if err := unix.Fstat(fd, &backup); err != nil || backup.Mode&unix.S_IFMT != unix.S_IFREG || backup.Nlink != 1 ||
		int(backup.Uid) != b.rootUID || int(backup.Gid) != b.rootGID ||
		(backup.Mode&07777 != 0600 && backup.Mode&07777 != 0644) {
		return osprovision.ErrUnsafe
	}
	if oldCurrent {
		if err := b.verifyInode(parent, backupName, backup); err != nil {
			return err
		}
		if err := unix.Unlinkat(parent, backupName, 0); err != nil {
			return err
		}
		if err := unix.Fsync(parent); err != nil {
			return err
		}
		return b.clearIntent(parent, name)
	}
	if !matchesIntent(r, observed, b.rootUID, b.rootGID) || backup.Mode&07777 != 0644 ||
		uint64(backup.Dev) != previous.Dev || backup.Ino != previous.Ino {
		return osprovision.ErrUnsafe
	}
	digest, err := hashFD(fd)
	if err != nil || digest != previous.Digest {
		return osprovision.ErrUnsafe
	}
	currentFD, err := child(parent, name, unix.O_RDONLY)
	if err != nil {
		return err
	}
	current, err := b.stampFor(r, currentFD)
	unix.Close(currentFD)
	if err != nil || current.Digest != r.Digest || current.UID != b.rootUID || current.GID != b.rootGID || current.Mode != 0644 {
		return osprovision.ErrUnsafe
	}
	if saved != previous && saved != current {
		return osprovision.ErrUnsafe
	}
	if saved == previous {
		if err := b.replaceStamp(parent, name, current); err != nil {
			return err
		}
		if err := unix.Fsync(parent); err != nil {
			return err
		}
	}
	if err := b.verifyInode(parent, backupName, backup); err != nil {
		return err
	}
	if err := unix.Unlinkat(parent, backupName, 0); err != nil {
		return err
	}
	if err := unix.Fsync(parent); err != nil {
		return err
	}
	return b.clearIntent(parent, name)
}
