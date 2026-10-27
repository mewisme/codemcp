//go:build linux

package worker

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
)

func TestPreparedLaunchPersistsSupervisorFenceAcrossBrokerRestart(t *testing.T) {
	s, req, _ := releaseFixture(t, "ready")
	lease := releaseRecord(t, s, req).Lease
	id := strings.Repeat("a", 64)
	if err := withLinuxOperationLease(t.Context(), s.config, lease, OperationLaunch, func() error {
		t.Fatal("unprepared lease admitted process launch")
		return nil
	}); !errors.Is(err, ErrLease) {
		t.Fatal(err)
	}
	if err := s.withLeases(func(j *leaseJournal, save func() error) error {
		changed, err := j.prepareLaunch(lease, id)
		if err != nil || !changed {
			t.Fatalf("launch intent was not reserved: %v", err)
		}
		return save()
	}); err != nil {
		t.Fatal(err)
	}
	s = restartReleaseFixture(t, s)
	if got, err := processLeaseSupervisor(t.Context(), s.config, lease); err != nil || got != id {
		t.Fatalf("restart lost process ownership: id=%s err=%v", got, err)
	}
	if err := withLinuxOperationLease(t.Context(), s.config, lease, OperationLaunch, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	if err := s.withLeases(func(j *leaseJournal, _ func() error) error {
		if changed, err := j.prepareLaunch(lease, strings.Repeat("b", 64)); !errors.Is(err, ErrLease) || changed {
			t.Fatalf("supervisor ownership changed: %v", err)
		}
		foreign := lease
		foreign.File.Inode++
		if _, err := j.prepareLaunch(foreign, id); !errors.Is(err, ErrLease) {
			t.Fatal("foreign root was prepared")
		}
		if changed, err := j.prepareLaunch(lease, id); err != nil || changed {
			t.Fatal("same owner was not idempotent")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	// This post-authorization fixture does not establish real principal separation.
	authority := &LinuxPrivilegedAuthority{config: s.config}
	if err := authority.ReleaseRoot(t.Context(), lease); !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("supervised root released without its supervisor: %v", err)
	}
	if _, err := os.Stat(req.Root); err != nil {
		t.Fatalf("supervised root was removed: %v", err)
	}
}

func TestFailedLaunchPreparationCannotAdmitHelper(t *testing.T) {
	s, req, _ := releaseFixture(t, "ready")
	lease := releaseRecord(t, s, req).Lease
	failed := errors.New("launch intent persistence failed")
	s.store = failingReleaseStore{leaseStore: s.store, state: "ready", err: failed}
	if err := s.withLeases(func(j *leaseJournal, save func() error) error {
		if _, err := j.prepareLaunch(lease, strings.Repeat("a", 64)); err != nil {
			return err
		}
		return save()
	}); !errors.Is(err, failed) {
		t.Fatal(err)
	}
	if err := withLinuxOperationLease(t.Context(), s.config, lease, OperationLaunch, func() error {
		t.Fatal("unpersisted launch intent admitted helper")
		return nil
	}); !errors.Is(err, ErrLease) {
		t.Fatal(err)
	}
}

func TestLaunchPreparationCannotBorrowSyntheticServiceIdentity(t *testing.T) {
	s, req, _ := releaseFixture(t, "ready")
	s.grants = panicWorkerGrant{}
	_, launch := launchFixture()
	launch.Lease = releaseRecord(t, s, req).Lease
	launch.Directory = req.WorkspaceRoot
	if err := s.PrepareWorkerLaunch(context.Background(), launch); !errors.Is(err, ErrIdentity) {
		t.Fatalf("synthetic identity reached launch authorization: %v", err)
	}
}
