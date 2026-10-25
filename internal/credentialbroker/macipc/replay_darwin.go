//go:build darwin

package macipc

import (
	"encoding/hex"
	"errors"
	"io"
	"os"
	"strings"
	"sync"

	"golang.org/x/sys/unix"
)

const replayLockName = "nonce.lock"

type replayStore struct {
	mu       sync.Mutex
	parentFD int
	fd       int
	name     string
	parent   unix.Stat_t
	dir      unix.Stat_t
}

func localReplayFilesystem(fd int) bool {
	var fs unix.Statfs_t
	return unix.Fstatfs(fd, &fs) == nil && fs.Flags&unix.MNT_LOCAL != 0
}

func openReplayStore(path string) (*replayStore, error) {
	if !canonical(path) || os.Getuid() != 0 || os.Geteuid() != 0 {
		return nil, ErrIdentity
	}
	parts := strings.Split(strings.TrimPrefix(path, "/"), "/")
	parentFD, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, ErrIdentity
	}
	defer func() {
		if parentFD >= 0 {
			_ = unix.Close(parentFD)
		}
	}()
	if !localReplayFilesystem(parentFD) {
		return nil, ErrIdentity
	}
	for i, part := range parts {
		if part == "" || part == "." || part == ".." {
			return nil, ErrIdentity
		}
		next, err := unix.Openat(parentFD, part, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if err != nil {
			return nil, ErrIdentity
		}
		var st unix.Stat_t
		if unix.Fstat(next, &st) != nil || !trustedReplayParent(st.Uid, uint32(st.Mode)) ||
			!localReplayFilesystem(next) {
			_ = unix.Close(next)
			return nil, ErrIdentity
		}
		if i < len(parts)-1 {
			_ = unix.Close(parentFD)
			parentFD = next
			continue
		}
		var parent unix.Stat_t
		if !trustedReplayDirectory(st.Uid, uint32(st.Mode)) || unix.Fstat(parentFD, &parent) != nil ||
			!trustedReplayParent(parent.Uid, uint32(parent.Mode)) {
			_ = unix.Close(next)
			return nil, ErrIdentity
		}
		s := &replayStore{parentFD: parentFD, fd: next, name: part, parent: parent, dir: st}
		parentFD = -1
		if s.verify() != nil || s.verifyLock() != nil {
			s.Close()
			return nil, ErrIdentity
		}
		return s, nil
	}
	return nil, ErrIdentity
}

func (s *replayStore) Close() {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.fd >= 0 {
		_ = unix.Close(s.fd)
		s.fd = -1
	}
	if s.parentFD >= 0 {
		_ = unix.Close(s.parentFD)
		s.parentFD = -1
	}
}

func (s *replayStore) verify() error {
	if s == nil || s.fd < 0 || s.parentFD < 0 {
		return ErrIdentity
	}
	var parent, dir, linked unix.Stat_t
	if unix.Fstat(s.parentFD, &parent) != nil || !sameFile(parent, s.parent) ||
		!trustedReplayParent(parent.Uid, uint32(parent.Mode)) || parent.Mode != s.parent.Mode ||
		unix.Fstat(s.fd, &dir) != nil || !sameFile(dir, s.dir) ||
		!trustedReplayDirectory(dir.Uid, uint32(dir.Mode)) || dir.Gid != s.dir.Gid ||
		unix.Fstatat(s.parentFD, s.name, &linked, unix.AT_SYMLINK_NOFOLLOW) != nil ||
		!sameFile(linked, s.dir) || linked.Mode != dir.Mode || linked.Uid != 0 ||
		!localReplayFilesystem(s.parentFD) || !localReplayFilesystem(s.fd) {
		return ErrIdentity
	}
	return nil
}

func verifiedReplayFile(dirFD int, name string) (unix.Stat_t, error) {
	var st unix.Stat_t
	if unix.Fstatat(dirFD, name, &st, unix.AT_SYMLINK_NOFOLLOW) != nil ||
		!trustedReplayFile(st.Uid, uint32(st.Mode), uint64(st.Nlink), st.Size) {
		return unix.Stat_t{}, ErrIdentity
	}
	return st, nil
}

func (s *replayStore) verifyLock() error {
	_, err := verifiedReplayFile(s.fd, replayLockName)
	return err
}

func validReplayMarker(name string) bool {
	if !strings.HasPrefix(name, "nonce-") || len(name) != len("nonce-")+64 {
		return false
	}
	value := name[len("nonce-"):]
	b, err := hex.DecodeString(value)
	return err == nil && len(b) == 32 && hex.EncodeToString(b) == value
}

func (s *replayStore) markerCount() (int, error) {
	dirFD, err := unix.Openat(s.fd, ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return 0, ErrIdentity
	}
	dir := os.NewFile(uintptr(dirFD), "replay-dir")
	defer dir.Close()
	names, err := dir.Readdirnames(MaxNonces + 2)
	if err != nil && !errors.Is(err, io.EOF) || len(names) > MaxNonces+1 {
		return 0, ErrAuth
	}
	count, lockCount := 0, 0
	for _, name := range names {
		if _, err := verifiedReplayFile(s.fd, name); err != nil {
			return 0, ErrIdentity
		}
		if name == replayLockName {
			lockCount++
		} else if validReplayMarker(name) {
			count++
		} else {
			return 0, ErrIdentity
		}
	}
	if lockCount != 1 || count >= MaxNonces {
		return 0, ErrAuth
	}
	return count, nil
}

func (s *replayStore) consume(nonce string) error {
	if !validReplayMarker("nonce-" + nonce) {
		return ErrAuth
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.verify() != nil {
		return ErrIdentity
	}
	lockStat, err := verifiedReplayFile(s.fd, replayLockName)
	if err != nil {
		return ErrIdentity
	}
	lockFD, err := unix.Openat(s.fd, replayLockName, unix.O_RDWR|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return ErrIdentity
	}
	defer unix.Close(lockFD)
	var opened unix.Stat_t
	if unix.Fstat(lockFD, &opened) != nil || !sameFile(opened, lockStat) ||
		opened.Mode != lockStat.Mode || opened.Uid != 0 || opened.Nlink != 1 {
		return ErrIdentity
	}
	if unix.Flock(lockFD, unix.LOCK_EX|unix.LOCK_NB) != nil {
		return ErrAuth
	}
	defer unix.Flock(lockFD, unix.LOCK_UN)
	linkedLock, err := verifiedReplayFile(s.fd, replayLockName)
	if s.verify() != nil || err != nil || !sameFile(linkedLock, opened) {
		return ErrIdentity
	}
	// Keep consumed markers permanently; clock rollback must not revive a nonce.
	if _, err := s.markerCount(); err != nil {
		return err
	}
	fd, err := unix.Openat(s.fd, "nonce-"+nonce, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0600)
	if err != nil {
		return ErrAuth
	}
	var created unix.Stat_t
	ok := unix.Fstat(fd, &created) == nil &&
		trustedReplayFile(created.Uid, uint32(created.Mode), uint64(created.Nlink), created.Size) &&
		unix.Fsync(fd) == nil
	_ = unix.Close(fd)
	if !ok || unix.Fsync(s.fd) != nil || s.verify() != nil {
		return ErrAuth
	}
	return nil
}
