//go:build linux

package worker

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"runtime"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

const (
	leaseJournalFile = "leases.json"
	leaseLockFile    = "leases.lock"
	maxLeaseBytes    = 16 << 20
)

type linuxLeaseStore struct {
	cfg Config
}

func newLeaseStore(cfg Config) (leaseStore, error) {
	if cfg.LeaseDir == "" {
		return nil, ErrUnprovisioned
	}
	store := &linuxLeaseStore{cfg: cfg}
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
			!safeLeaseAncestor(&st, cfg) {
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
		st.Uid != cfg.BrokerUID || st.Gid != cfg.BrokerGID || st.Mode&07777 != 0700 || st.Nlink < 2 {
		unix.Close(fd)
		return -1, fmt.Errorf("%w: lease directory is not broker-owned and private (uid=%d gid=%d mode=%#o)", ErrUnsafePath, st.Uid, st.Gid, st.Mode)
	}
	var fs unix.Statfs_t
	if err := unix.Fstatfs(fd, &fs); err != nil || !leaseFilesystemAllowed(int64(fs.Type)) {
		unix.Close(fd)
		return -1, ErrUnsafePath
	}
	return fd, nil
}

func leaseFilesystemAllowed(kind int64) bool {
	switch uint32(kind) {
	case 0x01021997, 0x65735546, 0x6969, 0xff534d42, 0x517b, 0x5346544e:
		return false
	default:
		return true
	}
}

func safeLeaseAncestor(st *unix.Stat_t, cfg Config) bool {
	return st.Mode&unix.S_IFMT == unix.S_IFDIR &&
		(st.Uid == 0 || st.Uid == cfg.BrokerUID) &&
		(st.Mode&0022 == 0 || st.Uid == 0 && st.Mode&unix.S_ISVTX != 0)
}

func (s *linuxLeaseStore) withLocked(fn func(*leaseJournal, func() error) error) error {
	dir, err := openLeaseDirectory(s.cfg)
	if err != nil {
		return err
	}
	defer unix.Close(dir)
	lock, err := unix.Openat(dir, leaseLockFile,
		unix.O_CREAT|unix.O_EXCL|unix.O_RDWR|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0600)
	created := err == nil
	if errors.Is(err, unix.EEXIST) {
		lock, err = unix.Openat(dir, leaseLockFile, unix.O_RDWR|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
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

func withActiveLinuxLease(ctx context.Context, cfg Config, lease RootLease, fn func() error) error {
	return withLinuxOperationLease(ctx, cfg, lease, OperationVerify, fn)
}

func withLinuxOperationLease(ctx context.Context, cfg Config, lease RootLease, operation Operation, fn func() error) error {
	if ctx == nil || ctx.Err() != nil || fn == nil {
		return ErrLease
	}
	switch operation {
	case OperationProvision, OperationVerify, OperationRelease, OperationLaunch:
	default:
		return ErrLease
	}
	var dir, lock int = -1, -1
	err := withBrokerLeaseFileIdentity(cfg, func() error {
		var err error
		dir, err = openLeaseDirectory(cfg)
		if err != nil {
			return err
		}
		lock, err = unix.Openat(dir, leaseLockFile, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
		if err != nil {
			return err
		}
		if err := checkLeaseFile(dir, lock, leaseLockFile, cfg); err != nil {
			return err
		}
		if err := unix.Flock(lock, unix.LOCK_SH|unix.LOCK_NB); err != nil {
			return err
		}
		if err := checkLeaseFile(dir, lock, leaseLockFile, cfg); err != nil {
			return err
		}
		j, err := readLeaseJournal(dir, cfg)
		if err != nil {
			return err
		}
		record, ok := j.Records[lease.Request.Root]
		if !ok || record.Lease != lease || ctx.Err() != nil {
			return ErrLease
		}
		switch operation {
		case OperationProvision:
			if record.State != "pending" {
				return ErrLease
			}
		case OperationVerify:
			if record.State != "pending" && record.State != "ready" {
				return ErrLease
			}
		case OperationLaunch:
			if record.State != "ready" || !lowerHex(record.SupervisorID, 64) {
				return ErrLease
			}
		case OperationRelease:
			if record.State != "releasing" {
				return ErrLease
			}
			parent, err := inspectStagingParentIdentity(cfg)
			if err != nil || parent != record.ReleaseParent {
				return ErrLease
			}
		}
		if ctx.Err() != nil {
			return ErrLease
		}
		return nil
	})
	if dir >= 0 {
		defer unix.Close(dir)
	}
	if lock >= 0 {
		defer unix.Close(lock)
		defer unix.Flock(lock, unix.LOCK_UN)
	}
	if err != nil {
		return errors.Join(ErrLease, err)
	}
	return fn()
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

func checkLeaseFile(dir, fd int, name string, cfg Config) error {
	var opened, current unix.Stat_t
	if err := unix.Fstat(fd, &opened); err != nil ||
		opened.Mode&unix.S_IFMT != unix.S_IFREG ||
		opened.Uid != cfg.BrokerUID || opened.Gid != cfg.BrokerGID ||
		opened.Mode&07777 != 0600 || opened.Nlink != 1 {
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

func writeLeaseJournal(dir int, journal *leaseJournal) error {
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
	renamed := false
	defer func() {
		if !renamed {
			_ = unix.Unlinkat(dir, name, 0)
		}
	}()
	for len(data) > 0 {
		n, err := unix.Write(fd, data)
		if err != nil || n <= 0 {
			unix.Close(fd)
			if err != nil {
				return err
			}
			return io.ErrShortWrite
		}
		data = data[n:]
	}
	if err := unix.Fsync(fd); err != nil {
		unix.Close(fd)
		return err
	}
	if err := unix.Close(fd); err != nil {
		return err
	}
	if err := unix.Renameat(dir, name, dir, leaseJournalFile); err != nil {
		return err
	}
	renamed = true
	return unix.Fsync(dir)
}
