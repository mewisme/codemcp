//go:build linux || darwin

package worker

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"golang.org/x/sys/unix"
)

const (
	leaseJournalFile = "leases.json"
	leaseLockFile    = "leases.lock"
	maxLeaseBytes    = 16 << 20
)

type unixLeaseStore struct {
	cfg Config
}

func newLeaseStore(cfg Config) (leaseStore, error) {
	if cfg.LeaseDir == "" {
		return nil, ErrUnprovisioned
	}
	store := &unixLeaseStore{cfg: cfg}
	if err := store.withLocked(func(*leaseJournal, func() error) error { return nil }); err != nil {
		return nil, err
	}
	return store, nil
}

func openLeaseDirectory(cfg Config) (int, error) {
	if !canonicalPath(cfg.LeaseDir) || cfg.LeaseDir == "/" {
		return -1, ErrUnsafePath
	}
	fd, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, errors.Join(ErrLease, err)
	}
	var st unix.Stat_t
	parts := strings.Split(strings.TrimPrefix(cfg.LeaseDir, "/"), "/")
	for i, part := range parts {
		if part == "" || part == "." || part == ".." || unix.Fstat(fd, &st) != nil ||
			!safeLeaseAncestor(&st, cfg) || workerStorageTrusted(fd) != nil {
			unix.Close(fd)
			return -1, fmt.Errorf("%w: untrusted lease path ancestor %q (uid=%d mode=%#o)", ErrUnsafePath, part, st.Uid, st.Mode)
		}
		next, err := unix.Openat(fd, part, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		unix.Close(fd)
		if err != nil {
			return -1, errors.Join(ErrUnsafePath, err)
		}
		fd = next
		if i == len(parts)-1 {
			break
		}
	}
	if err := unix.Fstat(fd, &st); err != nil || st.Mode&unix.S_IFMT != unix.S_IFDIR ||
		st.Uid != cfg.BrokerUID || st.Gid != cfg.BrokerGID || st.Mode&07777 != 0700 || !validWorkerDirectoryLinks(uint64(st.Nlink)) || workerStorageTrusted(fd) != nil {
		unix.Close(fd)
		return -1, fmt.Errorf("%w: lease directory is not broker-owned and private (uid=%d gid=%d mode=%#o)", ErrUnsafePath, st.Uid, st.Gid, st.Mode)
	}
	if err := leaseStorageTrusted(fd); err != nil {
		unix.Close(fd)
		return -1, err
	}
	return fd, nil
}

func safeLeaseAncestor(st *unix.Stat_t, cfg Config) bool {
	return st.Mode&unix.S_IFMT == unix.S_IFDIR &&
		(st.Uid == 0 || st.Uid == cfg.BrokerUID) &&
		(st.Mode&0022 == 0 || st.Uid == 0 && st.Mode&unix.S_ISVTX != 0)
}

func (s *unixLeaseStore) withLocked(fn func(*leaseJournal, func() error) error) error {
	dir, err := openLeaseDirectory(s.cfg)
	if err != nil {
		return err
	}
	defer unix.Close(dir)
	lock, err := unix.Openat(dir, leaseLockFile,
		unix.O_CREAT|unix.O_EXCL|unix.O_RDWR|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0600)
	created := err == nil
	if errors.Is(err, unix.EEXIST) {
		lock, err = unix.Openat(dir, leaseLockFile, unix.O_RDWR|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	}
	if err != nil {
		return errors.Join(ErrLease, err)
	}
	defer unix.Close(lock)
	if err := checkLeaseFile(dir, lock, leaseLockFile, s.cfg); err != nil {
		return err
	}
	if err := unix.Flock(lock, unix.LOCK_EX); err != nil {
		return errors.Join(ErrLease, err)
	}
	defer unix.Flock(lock, unix.LOCK_UN)
	if err := checkLeaseFile(dir, lock, leaseLockFile, s.cfg); err != nil {
		return err
	}
	journal, err := readLeaseJournal(dir, s.cfg)
	if errors.Is(err, unix.ENOENT) && created {
		journal = &leaseJournal{Version: 1, ConfigID: leaseConfigID(s.cfg), Records: make(map[string]leaseRecord)}
		err = writeLeaseJournal(dir, journal)
	}
	if err != nil {
		return errors.Join(ErrLease, err)
	}
	return fn(journal, func() error {
		if err := writeLeaseJournal(dir, journal); err != nil {
			return errors.Join(ErrLease, err)
		}
		return nil
	})
}

func checkLeaseFile(dir, fd int, name string, cfg Config) error {
	var opened, current unix.Stat_t
	if err := unix.Fstat(fd, &opened); err != nil ||
		opened.Mode&unix.S_IFMT != unix.S_IFREG ||
		opened.Uid != cfg.BrokerUID || opened.Gid != cfg.BrokerGID ||
		opened.Mode&07777 != 0600 || opened.Nlink != 1 || workerStorageTrusted(fd) != nil {
		return ErrLease
	}
	if err := unix.Fstatat(dir, name, &current, unix.AT_SYMLINK_NOFOLLOW); err != nil ||
		!sameLeaseFile(&opened, &current) {
		return ErrLease
	}
	return nil
}

func sameLeaseFile(a, b *unix.Stat_t) bool {
	return a.Dev == b.Dev && a.Ino == b.Ino && a.Mode == b.Mode &&
		a.Uid == b.Uid && a.Gid == b.Gid && a.Nlink == b.Nlink
}

func readLeaseJournal(dir int, cfg Config) (*leaseJournal, error) {
	fd, err := unix.Openat(dir, leaseJournalFile, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	if err := checkLeaseFile(dir, fd, leaseJournalFile, cfg); err != nil {
		unix.Close(fd)
		return nil, err
	}
	file := os.NewFile(uintptr(fd), leaseJournalFile)
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxLeaseBytes+1))
	if err != nil || len(data) > maxLeaseBytes || checkLeaseFile(dir, fd, leaseJournalFile, cfg) != nil {
		return nil, ErrLease
	}
	if err := rejectDuplicateHelperKeys(json.NewDecoder(bytes.NewReader(data)), 0); err != nil {
		return nil, ErrLease
	}
	var journal leaseJournal
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&journal); err != nil {
		return nil, ErrLease
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) ||
		journal.Version != 1 || journal.ConfigID != leaseConfigID(cfg) || journal.Records == nil {
		return nil, ErrLease
	}
	for root, record := range journal.Records {
		if record.SupervisorID != "" && !lowerHex(record.SupervisorID, 64) {
			return nil, ErrLease
		}
		if root != record.Lease.Request.Root || validateRequest(cfg, record.Lease.Request) != nil ||
			record.Lease.File.Device == 0 || record.Lease.File.Inode == 0 ||
			(record.State != "pending" && record.State != "ready" && record.State != "releasing" && record.State != "released") {
			return nil, ErrLease
		}
		if record.State == "releasing" && (record.ReleaseParent.Device == 0 || record.ReleaseParent.Inode == 0) {
			return nil, ErrLease
		}
		if (record.ReleaseParent.Device == 0) != (record.ReleaseParent.Inode == 0) {
			return nil, ErrLease
		}
		if (record.State == "pending" || record.State == "ready") && record.ReleaseParent != (FileIdentity{}) {
			return nil, ErrLease
		}
	}
	return &journal, nil
}

func writeLeaseJournal(dir int, journal *leaseJournal) (err error) {
	data, err := json.Marshal(journal)
	if err != nil || len(data) > maxLeaseBytes {
		return ErrLease
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	name := ".leases-" + hex.EncodeToString(nonce[:])
	fd, err := unix.Openat(dir, name,
		unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0600)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, unix.Close(fd)) }()
	renamed := false
	defer func() {
		if !renamed {
			_ = unix.Unlinkat(dir, name, 0)
		}
	}()
	for len(data) > 0 {
		n, err := unix.Write(fd, data)
		if err != nil || n <= 0 {
			if err != nil {
				return err
			}
			return io.ErrShortWrite
		}
		data = data[n:]
	}
	if err := syncWorkerLeaseFile(fd); err != nil {
		return err
	}
	if err := unix.Renameat(dir, name, dir, leaseJournalFile); err != nil {
		return err
	}
	renamed = true
	if err := unix.Fsync(dir); err != nil {
		return err
	}
	return syncWorkerLeaseFile(fd)
}
