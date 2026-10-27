//go:build windows

package worker

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsReadOnlyOperationLeaseHoldsBrokerLockWithoutWriting(t *testing.T) {
	cfg, req := windowsLeaseFixture(t)
	store, err := newLeaseStore(cfg)
	if err != nil {
		t.Fatal(err)
	}
	lease := RootLease{Request: req, File: FileIdentity{Device: 1, Inode: 2, Created: 3}}
	if err := store.withLocked(func(j *leaseJournal, save func() error) error {
		if err := j.reserve(lease); err != nil {
			return err
		}
		return save()
	}); err != nil {
		t.Fatal(err)
	}
	journalPath := filepath.Join(cfg.LeaseDir, windowsLeaseJournal)
	before, err := os.ReadFile(journalPath)
	if err != nil {
		t.Fatal(err)
	}
	called := false
	err = readWindowsOperationLease(context.Background(), cfg, lease, OperationProvision, func(record leaseRecord) error {
		called = true
		if record.Lease != lease || record.State != "pending" {
			t.Fatal("helper received a different lease")
		}
		if err := store.withLocked(func(*leaseJournal, func() error) error { return nil }); !errors.Is(err, ErrLease) {
			t.Fatalf("broker writer crossed live helper read lock: %v", err)
		}
		return nil
	})
	if err != nil || !called {
		t.Fatalf("read-only admission: %v", err)
	}
	after, err := os.ReadFile(journalPath)
	if err != nil || string(after) != string(before) {
		t.Fatalf("helper rewrote broker state: %v", err)
	}
	if err := store.withLocked(func(*leaseJournal, func() error) error {
		return readWindowsOperationLease(context.Background(), cfg, lease, OperationProvision, func(leaseRecord) error {
			t.Fatal("helper crossed broker exclusive lock")
			return nil
		})
	}); !errors.Is(err, ErrLease) {
		t.Fatalf("writer/read contention: %v", err)
	}
	if err := os.Remove(filepath.Join(cfg.LeaseDir, windowsLeaseLock)); err != nil {
		t.Fatal(err)
	}
	if err := readWindowsOperationLease(context.Background(), cfg, lease, OperationProvision, func(leaseRecord) error {
		t.Fatal("missing initialized lock admitted")
		return nil
	}); err == nil {
		t.Fatal("missing initialized lock was recreated")
	}
	if _, err := os.Stat(filepath.Join(cfg.LeaseDir, windowsLeaseLock)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("helper created broker lock: %v", err)
	}
}

func TestWindowsHelperRejectsThreadImpersonation(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	cfg, _ := sidWorkerConfig()
	cfg.HelperSID = user.User.Sid.String()
	if !validSIDConfig(cfg) {
		t.Skip("requires a dedicated local account distinct from the synthetic roles")
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := verifyWindowsHelperIdentity(cfg); err != nil {
		t.Fatal(err)
	}
	if err := windows.ImpersonateSelf(windows.SecurityImpersonation); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := windows.RevertToSelf(); err != nil {
			t.Fatalf("restore test thread identity: %v", err)
		}
	}()
	if err := verifyWindowsHelperIdentity(cfg); !errors.Is(err, ErrIdentity) {
		t.Fatalf("impersonated thread admitted: %v", err)
	}
}
