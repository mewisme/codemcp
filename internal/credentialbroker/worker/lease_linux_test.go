//go:build linux

package worker

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestRootHelperLeaseReadRejectsRevocationAndNeverWrites(t *testing.T) {
	cfg, req := testLeaseConfig(t)
	lease := RootLease{Request: req, File: FileIdentity{Device: 12, Inode: 34}}
	store := testLease(t, cfg, req)
	check := func(want bool) {
		t.Helper()
		path := filepath.Join(cfg.LeaseDir, leaseJournalFile)
		before, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		called := false
		err = withActiveLinuxLease(context.Background(), cfg, lease, func() error {
			called = true
			return nil
		})
		if (err == nil) != want || called != want {
			t.Fatalf("active=%v callback=%v err=%v", want, called, err)
		}
		after, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(before, after) {
			t.Fatalf("root helper modified broker lease journal: %v", err)
		}
	}
	check(false)
	if err := store.withLocked(func(j *leaseJournal, save func() error) error {
		if err := j.reserve(lease); err != nil {
			return err
		}
		return save()
	}); err != nil {
		t.Fatal(err)
	}
	check(true)
	wrong := lease
	wrong.File.Inode++
	if err := withActiveLinuxLease(context.Background(), cfg, wrong, func() error { return nil }); !errors.Is(err, ErrLease) {
		t.Fatalf("different inode accepted: %v", err)
	}
	wrong = lease
	wrong.Request.AttemptID = "new-attempt"
	if err := withActiveLinuxLease(context.Background(), cfg, wrong, func() error { return nil }); !errors.Is(err, ErrLease) {
		t.Fatalf("different attempt accepted: %v", err)
	}
	if err := store.withLocked(func(j *leaseJournal, save func() error) error {
		j.ready(req.Root)
		return save()
	}); err != nil {
		t.Fatal(err)
	}
	check(true)
	if err := store.withLocked(func(j *leaseJournal, save func() error) error {
		j.released(req.Root)
		return save()
	}); err != nil {
		t.Fatal(err)
	}
	check(false)
}

func TestRootHelperLeaseReadRefusesMissingOrBusyJournal(t *testing.T) {
	cfg, req := testLeaseConfig(t)
	lease := RootLease{Request: req, File: FileIdentity{Device: 12, Inode: 34}}
	if err := withActiveLinuxLease(context.Background(), cfg, lease, func() error { return nil }); !errors.Is(err, ErrLease) {
		t.Fatalf("missing journal created or accepted: %v", err)
	}
	if _, err := os.Stat(filepath.Join(cfg.LeaseDir, leaseLockFile)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("read-only helper created lock: %v", err)
	}
	store := testLease(t, cfg, req)
	if err := store.withLocked(func(j *leaseJournal, save func() error) error {
		if err := j.reserve(lease); err != nil {
			return err
		}
		return save()
	}); err != nil {
		t.Fatal(err)
	}
	fd, err := unix.Open(filepath.Join(cfg.LeaseDir, leaseLockFile), unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	if err := unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	if err := withActiveLinuxLease(context.Background(), cfg, lease, func() error { t.Fatal("entered while locked"); return nil }); !errors.Is(err, ErrLease) {
		t.Fatalf("busy journal authorized: %v", err)
	}
	if err := unix.Flock(fd, unix.LOCK_UN); err != nil {
		t.Fatal(err)
	}
	if err := withActiveLinuxLease(context.Background(), cfg, lease, func() error {
		other, err := unix.Open(filepath.Join(cfg.LeaseDir, leaseLockFile), unix.O_RDONLY|unix.O_CLOEXEC, 0)
		if err != nil {
			return err
		}
		defer unix.Close(other)
		if err := unix.Flock(other, unix.LOCK_EX|unix.LOCK_NB); !errors.Is(err, unix.EWOULDBLOCK) {
			return errors.New("release could acquire exclusive lock during verification")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(cfg.LeaseDir, leaseJournalFile)); err != nil {
		t.Fatal(err)
	}
	if err := withActiveLinuxLease(context.Background(), cfg, lease, func() error { return nil }); !errors.Is(err, ErrLease) {
		t.Fatalf("deleted journal accepted: %v", err)
	}
}

func TestRootHelperLeaseReadRejectsAmbiguousJournal(t *testing.T) {
	cfg, req := testLeaseConfig(t)
	lease := RootLease{Request: req, File: FileIdentity{Device: 12, Inode: 34}}
	store := testLease(t, cfg, req)
	if err := store.withLocked(func(j *leaseJournal, save func() error) error {
		if err := j.reserve(lease); err != nil {
			return err
		}
		return save()
	}); err != nil {
		t.Fatal(err)
	}
	journal := filepath.Join(cfg.LeaseDir, leaseJournalFile)
	data, err := os.ReadFile(journal)
	if err != nil {
		t.Fatal(err)
	}
	modified := bytes.Replace(data, []byte(`"state":"pending"`), []byte(`"state":"released","STATE":"pending"`), 1)
	if bytes.Equal(data, modified) {
		t.Fatal("fixture did not modify the durable journal")
	}
	if err := os.WriteFile(journal, modified, 0600); err != nil {
		t.Fatal(err)
	}
	if err := withActiveLinuxLease(context.Background(), cfg, lease, func() error {
		t.Fatal("ambiguous journal admitted")
		return nil
	}); !errors.Is(err, ErrLease) {
		t.Fatalf("ambiguous lease status accepted: %v", err)
	}
}

func TestRootHelperLeaseReadRejectsSymlinkAndFIFO(t *testing.T) {
	for _, kind := range []string{"symlink", "fifo"} {
		t.Run(kind, func(t *testing.T) {
			cfg, req := testLeaseConfig(t)
			lease := RootLease{Request: req, File: FileIdentity{Device: 12, Inode: 34}}
			testLease(t, cfg, req)
			journal := filepath.Join(cfg.LeaseDir, leaseJournalFile)
			if err := os.Remove(journal); err != nil {
				t.Fatal(err)
			}
			var err error
			if kind == "symlink" {
				err = os.Symlink(filepath.Join(cfg.LeaseDir, leaseLockFile), journal)
			} else {
				err = unix.Mkfifo(journal, 0600)
			}
			if err != nil {
				t.Fatal(err)
			}
			if err := withActiveLinuxLease(context.Background(), cfg, lease, func() error {
				t.Fatal("special file entered helper verification")
				return nil
			}); !errors.Is(err, ErrLease) {
				t.Fatalf("special-file journal was accepted: %v", err)
			}
		})
	}
}

func TestBrokerLeaseReaderCannotChangeFilesystemIdentity(t *testing.T) {
	cfg, _ := testLeaseConfig(t)
	if err := withBrokerLeaseFileIdentity(cfg, func() error {
		uid, ue := currentLinuxFilesystemID(unix.SYS_SETFSUID)
		gid, ge := currentLinuxFilesystemID(unix.SYS_SETFSGID)
		if ue != nil || ge != nil || uid != cfg.BrokerUID || gid != cfg.BrokerGID {
			return ErrIdentity
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	invalid := cfg
	invalid.BrokerGID++
	if os.Geteuid() != 0 {
		if err := withBrokerLeaseFileIdentity(invalid, func() error { t.Fatal("switched privileged filesystem identity without root"); return nil }); !errors.Is(err, ErrIdentity) {
			t.Fatalf("unprivileged process impersonated broker GID: %v", err)
		}
	}
}

func TestLinuxLeaseJournalRejectsSharedFilesystemTypes(t *testing.T) {
	for _, kind := range []int64{0x01021997, 0x65735546, 0x6969, 0xff534d42, 0x517b, 0x5346544e} {
		if leaseFilesystemAllowed(kind) || leaseFilesystemAllowed(int64(int32(uint32(kind)))) {
			t.Fatalf("shared filesystem %#x accepted for lease journal", kind)
		}
	}
	for _, kind := range []int64{0xef53, 0x58465342, 0x9123683e} {
		if !leaseFilesystemAllowed(kind) {
			t.Fatalf("local filesystem %#x rejected", kind)
		}
	}
}
