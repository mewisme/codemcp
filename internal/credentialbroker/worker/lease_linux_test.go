//go:build linux

package worker

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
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

func testLeaseConfig(t *testing.T) (Config, Request) {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("broker lease fixtures require a nonroot principal; rootless namespace probes run separately")
	}
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	base := t.TempDir()
	if err := os.Chmod(base, 0700); err != nil {
		t.Fatal(err)
	}
	leaseDir := filepath.Join(base, "broker-leases")
	if err := os.Mkdir(leaseDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(leaseDir, 0700); err != nil {
		t.Fatal(err)
	}
	cfg := Config{
		BrokerUID: uint32(os.Geteuid()), BrokerGID: uint32(os.Getegid()),
		ControllerUID: uint32(os.Geteuid()) + 1, ControllerGID: uint32(os.Getegid()) + 1,
		StagingParent: filepath.Join(base, "staging"), LeaseDir: leaseDir,
		OperatorConfigRoots: []string{filepath.Join(base, "operator")},
	}
	req := Request{
		WorkspaceID: "ws-test", AttemptID: "attempt-1",
		WorkspaceRoot: filepath.Join(base, "workspace"),
		Root:          filepath.Join(cfg.StagingParent, "worker"),
		WorkerUID:     cfg.ControllerUID + 1, WorkerGID: cfg.ControllerGID + 1,
	}
	if err := validateConfigPaths(cfg); err != nil {
		t.Fatal(err)
	}
	if err := validateRequest(cfg, req); err != nil {
		t.Fatal(err)
	}
	return cfg, req
}

func testLease(t *testing.T, cfg Config, req Request) leaseStore {
	t.Helper()
	store, err := newLeaseStore(cfg)
	if err != nil {
		t.Fatalf("open journal %q under uid=%d gid=%d: %v", cfg.LeaseDir, os.Geteuid(), os.Getegid(), err)
	}
	return store
}

func TestLinuxLeaseJournalRecoversPendingAndRejectsReplays(t *testing.T) {
	cfg, req := testLeaseConfig(t)
	lease := RootLease{Request: req, File: FileIdentity{Device: 12, Inode: 34}}
	first := testLease(t, cfg, req)
	if err := first.withLocked(func(j *leaseJournal, save func() error) error {
		if err := j.reserve(lease); err != nil {
			return err
		}
		return save()
	}); err != nil {
		t.Fatal(err)
	}

	second := testLease(t, cfg, req)
	if err := second.withLocked(func(j *leaseJournal, save func() error) error {
		got, err := j.active(req)
		if err != nil || got != lease || j.Records[req.Root].State != "pending" {
			t.Fatalf("pending handoff not recoverable after restart: lease=%+v err=%v", got, err)
		}
		if err := j.reserve(lease); !errors.Is(err, ErrLease) {
			t.Fatalf("duplicate provision accepted: %v", err)
		}
		replay := lease
		replay.Request.AttemptID = "attempt-2"
		if err := j.reserve(replay); !errors.Is(err, ErrLease) {
			t.Fatalf("competing attempt on same root accepted: %v", err)
		}
		j.ready(req.Root)
		return save()
	}); err != nil {
		t.Fatal(err)
	}

	third := testLease(t, cfg, req)
	if err := third.withLocked(func(j *leaseJournal, save func() error) error {
		if j.Records[req.Root].State != "ready" {
			t.Fatal("verified state not persisted")
		}
		wrong := req
		wrong.AttemptID = "replayed-attempt"
		if _, err := j.active(wrong); !errors.Is(err, ErrLease) {
			t.Fatalf("replayed request could access lease: %v", err)
		}
		if err := matchLeaseFile(lease, FileIdentity{Device: 12, Inode: 35}); !errors.Is(err, ErrUnsafePath) {
			t.Fatalf("inode replacement accepted: %v", err)
		}
		if err := matchLeaseFile(lease, lease.File); err != nil {
			t.Fatal(err)
		}
		j.released(req.Root)
		return save()
	}); err != nil {
		t.Fatal(err)
	}

	fourth := testLease(t, cfg, req)
	if err := fourth.withLocked(func(j *leaseJournal, _ func() error) error {
		if j.Records[req.Root].State != "released" {
			t.Fatal("released tombstone lost across restart")
		}
		if _, err := j.active(req); !errors.Is(err, ErrLease) {
			t.Fatalf("release replay was authorized: %v", err)
		}
		if err := j.reserve(lease); !errors.Is(err, ErrLease) {
			t.Fatalf("re-provision replay accepted: %v", err)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestLinuxLeaseJournalSerializesIndependentServices(t *testing.T) {
	cfg, req := testLeaseConfig(t)
	a := testLease(t, cfg, req)
	b := testLease(t, cfg, req)
	lease := RootLease{Request: req, File: FileIdentity{Device: 9, Inode: 71}}
	var wg sync.WaitGroup
	outcomes := make(chan error, 2)
	for _, store := range []leaseStore{a, b} {
		wg.Add(1)
		go func(s leaseStore) {
			defer wg.Done()
			outcomes <- s.withLocked(func(j *leaseJournal, save func() error) error {
				if err := j.reserve(lease); err != nil {
					return err
				}
				return save()
			})
		}(store)
	}
	wg.Wait()
	close(outcomes)
	var successes, duplicates int
	for err := range outcomes {
		switch {
		case err == nil:
			successes++
		case errors.Is(err, ErrLease):
			duplicates++
		default:
			t.Fatalf("unexpected lease error: %v", err)
		}
	}
	if successes != 1 || duplicates != 1 {
		t.Fatalf("independent services accepted duplicate handoff: successes=%d duplicates=%d", successes, duplicates)
	}
}

func TestLinuxLeaseJournalFailsClosedOnMissingOrCorruptLedger(t *testing.T) {
	for _, tc := range []struct {
		name   string
		damage func(*testing.T, Config)
	}{
		{"missing", func(t *testing.T, cfg Config) {
			t.Helper()
			if err := os.Remove(filepath.Join(cfg.LeaseDir, leaseJournalFile)); err != nil {
				t.Fatal(err)
			}
		}},
		{"corrupt", func(t *testing.T, cfg Config) {
			t.Helper()
			if err := os.WriteFile(filepath.Join(cfg.LeaseDir, leaseJournalFile), []byte("not-json"), 0600); err != nil {
				t.Fatal(err)
			}
		}},
		{"insecure_permissions", func(t *testing.T, cfg Config) {
			t.Helper()
			if err := os.Chmod(filepath.Join(cfg.LeaseDir, leaseJournalFile), 0644); err != nil {
				t.Fatal(err)
			}
		}},
		{"symlinked_file", func(t *testing.T, cfg Config) {
			t.Helper()
			path := filepath.Join(cfg.LeaseDir, leaseJournalFile)
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(filepath.Join(cfg.LeaseDir, leaseLockFile), path); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg, req := testLeaseConfig(t)
			testLease(t, cfg, req)
			tc.damage(t, cfg)
			if _, err := newLeaseStore(cfg); !errors.Is(err, ErrLease) {
				t.Fatalf("invalid persisted ledger accepted: %v", err)
			}
		})
	}
}

func TestLinuxLeaseJournalRejectsWrongConfigAndUnsafeRoot(t *testing.T) {
	cfg, req := testLeaseConfig(t)
	missing := cfg
	missing.LeaseDir = ""
	if _, err := newLeaseStore(missing); !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("missing broker ledger allowed: %v", err)
	}
	testLease(t, cfg, req)
	modified := cfg
	modified.OperatorConfigRoots = []string{filepath.Join(filepath.Dir(cfg.StagingParent), "other-operator")}
	if _, err := newLeaseStore(modified); !errors.Is(err, ErrLease) {
		t.Fatalf("journal reused under changed isolation policy: %v", err)
	}
	modified = cfg
	modified.LeaseDir = filepath.Join(cfg.StagingParent, "leases")
	if err := validateConfigPaths(modified); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("lease directory under resource root accepted: %v", err)
	}
	req.WorkspaceRoot = cfg.LeaseDir
	if err := validateRequest(cfg, req); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("worker workspace allowed to contain broker ledger: %v", err)
	}
	if err := os.Chmod(cfg.LeaseDir, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := newLeaseStore(cfg); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("nonprivate ledger directory accepted: %v", err)
	}
}
