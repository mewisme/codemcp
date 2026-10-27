//go:build linux || darwin

package worker

import (
	"context"
	"errors"
	"path/filepath"

	"golang.org/x/sys/unix"
)

type unixRootCleaner struct {
	controllerUID uint32
	controllerGID uint32
	workerUID     uint32
	device        uint64
	openChild     func(int, string) (int, error)
	authorizeSeal func(string, unix.Stat_t) error
}

func (c unixRootCleaner) seal(ctx context.Context, fd int, relative string) error {
	var before, after unix.Stat_t
	if c.controllerUID == 0 || c.controllerGID == 0 || c.workerUID == 0 ||
		unix.Fstat(fd, &before) != nil || uint64(before.Dev) != c.device || before.Ino == 0 ||
		before.Mode&unix.S_IFMT != unix.S_IFDIR || (before.Uid != c.workerUID && before.Uid != c.controllerUID) ||
		workerStorageTrusted(fd) != nil {
		return ErrUnsafePath
	}
	if c.authorizeSeal != nil {
		if err := c.authorizeSeal(relative, before); err != nil {
			return err
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := unix.Fchown(fd, int(c.controllerUID), int(c.controllerGID)); err != nil {
		return errors.Join(ErrUnsafePath, err)
	}
	if err := unix.Fchmod(fd, 0700); err != nil {
		return errors.Join(ErrUnsafePath, err)
	}
	if unix.Fstat(fd, &after) != nil || before.Dev != after.Dev || before.Ino != after.Ino ||
		!privateWorkerDirectory(&after, c.controllerUID, c.controllerGID) || workerStorageTrusted(fd) != nil {
		return ErrUnsafePath
	}
	return nil
}

func (c unixRootCleaner) removeContents(ctx context.Context, dir, depth int, remaining *int) error {
	return c.removeContentsAt(ctx, dir, ".", depth, remaining)
}

func (c unixRootCleaner) removeContentsAt(ctx context.Context, dir int, relative string, depth int, remaining *int) error {
	if ctx == nil || remaining == nil || c.openChild == nil || depth > 32 {
		return ErrUnsafePath
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	// Seal parents before opening children so worker-held descriptors cannot rename the traversal.
	if err := c.seal(ctx, dir, relative); err != nil {
		return err
	}
	names, err := unixDirectoryNames(dir)
	if err != nil {
		return err
	}
	for _, name := range names {
		if err := ctx.Err(); err != nil {
			return err
		}
		*remaining = *remaining - 1
		if *remaining < 0 || name == "." || name == ".." {
			return ErrUnsafePath
		}
		var st unix.Stat_t
		if unix.Fstatat(dir, name, &st, unix.AT_SYMLINK_NOFOLLOW) != nil || uint64(st.Dev) != c.device {
			return ErrUnsafePath
		}
		switch st.Mode & unix.S_IFMT {
		case unix.S_IFDIR:
			if err := c.removeDirectory(ctx, dir, name, filepath.Join(relative, name), st, depth, remaining); err != nil {
				return err
			}
		case unix.S_IFREG, unix.S_IFLNK:
			if st.Uid != c.workerUID || st.Mode&unix.S_IFMT == unix.S_IFREG && st.Nlink != 1 {
				return ErrUnsafePath
			}
			if err := unix.Unlinkat(dir, name, 0); err != nil {
				return errors.Join(ErrUnsafePath, err)
			}
		default:
			return ErrUnsafePath
		}
	}
	return nil
}

func (c unixRootCleaner) removeDirectory(ctx context.Context, parent int, name, relative string, linked unix.Stat_t, depth int, remaining *int) error {
	if linked.Uid != c.workerUID && (linked.Uid != c.controllerUID || c.authorizeSeal == nil) {
		return ErrUnsafePath
	}
	child, err := c.openChild(parent, name)
	if err != nil {
		return err
	}
	defer unix.Close(child)
	var opened, current unix.Stat_t
	if unix.Fstat(child, &opened) != nil || !sameRootState(&linked, &opened) {
		return ErrUnsafePath
	}
	if err := c.removeContentsAt(ctx, child, relative, depth+1, remaining); err != nil {
		return err
	}
	if unix.Fstatat(parent, name, &current, unix.AT_SYMLINK_NOFOLLOW) != nil ||
		current.Dev != opened.Dev || current.Ino != opened.Ino ||
		!privateWorkerDirectory(&current, c.controllerUID, c.controllerGID) {
		return ErrUnsafePath
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := unix.Unlinkat(parent, name, unix.AT_REMOVEDIR); err != nil {
		return errors.Join(ErrUnsafePath, err)
	}
	return nil
}
