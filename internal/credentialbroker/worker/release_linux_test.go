//go:build linux

package worker

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
)

type releaseTestAuthority struct {
	panicWorkerAuthority
	cfg     Config
	calls   atomic.Int32
	release func(RootLease) error
}

func (a *releaseTestAuthority) ReleaseRoot(ctx context.Context, lease RootLease) error {
	a.calls.Add(1)
	return withLinuxOperationLease(ctx, a.cfg, lease, OperationRelease, func() error {
		if requireRootAbsent(lease.Request.Root, a.cfg) == nil {
			if a.release != nil {
				return a.release(lease)
			}
			return nil
		}
		file, err := inspectRootForRelease(lease.Request.Root, a.cfg, lease.Request)
		if err != nil {
			return err
		}
		if err := matchLeaseFile(lease, file); err != nil {
			return err
		}
		if a.release != nil {
			return a.release(lease)
		}
		return os.Remove(lease.Request.Root)
	})
}

func releaseFixture(t *testing.T, state string) (*Service, Request, *releaseTestAuthority) {
	t.Helper()
	cfg, req := testLeaseConfig(t)
	// Exercise post-authorization filesystem recovery without claiming OS principal separation.
	cfg.ControllerUID, cfg.ControllerGID = cfg.BrokerUID, cfg.BrokerGID
	for _, path := range []string{cfg.StagingParent, req.Root} {
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	store := testLease(t, cfg, req)
	file, err := inspectRoot(req.Root, cfg, cfg.ControllerUID, cfg.ControllerGID)
	if err != nil {
		t.Fatal(err)
	}
	lease := RootLease{Request: req, File: file}
	if err := store.withLocked(func(j *leaseJournal, save func() error) error {
		if err := j.reserve(lease); err != nil {
			return err
		}
		if state == "ready" {
			j.ready(req.Root)
		}
		return save()
	}); err != nil {
		t.Fatal(err)
	}
	authority := &releaseTestAuthority{cfg: cfg}
	return &Service{config: cfg, store: store, authority: authority}, req, authority
}

func releaseRecord(t *testing.T, s *Service, req Request) leaseRecord {
	t.Helper()
	var record leaseRecord
	if err := s.withLeases(func(j *leaseJournal, _ func() error) error {
		record = j.Records[req.Root]
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return record
}

func restartReleaseFixture(t *testing.T, s *Service) *Service {
	t.Helper()
	store, err := newLeaseStore(s.config)
	if err != nil {
		t.Fatal(err)
	}
	return &Service{config: s.config, store: store, authority: s.authority}
}

func TestWorkerReleasePersistsIntentAndRetainsTombstone(t *testing.T) {
	for _, state := range []string{"pending", "ready"} {
		t.Run(state, func(t *testing.T) {
			s, req, authority := releaseFixture(t, state)
			if err := s.releaseLeasedRoot(t.Context(), req); err != nil {
				t.Fatalf("release %s root: %v", state, err)
			}
			record := releaseRecord(t, s, req)
			if record.State != "released" || record.ReleaseParent == (FileIdentity{}) || authority.calls.Load() != 1 {
				t.Fatalf("release intent or helper call missing: %+v calls=%d", record, authority.calls.Load())
			}
			s = restartReleaseFixture(t, s)
			if err := s.releaseLeasedRoot(t.Context(), req); err != nil || authority.calls.Load() != 1 {
				t.Fatalf("lost reply retry invoked helper again: calls=%d err=%v", authority.calls.Load(), err)
			}
			if err := os.Mkdir(req.Root, 0700); err != nil {
				t.Fatal(err)
			}
			if err := s.releaseLeasedRoot(t.Context(), req); err == nil || authority.calls.Load() != 1 {
				t.Fatalf("tombstone removed replacement root: calls=%d err=%v", authority.calls.Load(), err)
			}
			if _, err := os.Stat(req.Root); err != nil {
				t.Fatalf("replacement root lost: %v", err)
			}
		})
	}
}

func TestWorkerReleaseFixtureCannotBypassServiceIdentity(t *testing.T) {
	s, req, authority := releaseFixture(t, "ready")
	s.grants = panicWorkerGrant{}
	if err := s.ReleaseWorkerResources(t.Context(), req); !errors.Is(err, ErrIdentity) || authority.calls.Load() != 0 {
		t.Fatalf("synthetic principals admitted to public service: calls=%d err=%v", authority.calls.Load(), err)
	}
	if _, err := NewService(s.config, s.grants, authority); !errors.Is(err, ErrIdentity) {
		t.Fatalf("synthetic principals admitted during service construction: %v", err)
	}
}

func TestWorkerReleaseRecoversHelperFailureBeforeAndAfterRemoval(t *testing.T) {
	for _, removed := range []bool{false, true} {
		name := "before-removal"
		if removed {
			name = "after-removal"
		}
		t.Run(name, func(t *testing.T) {
			s, req, authority := releaseFixture(t, "pending")
			failed := errors.New("helper response lost")
			authority.release = func(lease RootLease) error {
				if removed {
					if err := os.Remove(lease.Request.Root); err != nil {
						return err
					}
				}
				return failed
			}
			if err := s.releaseLeasedRoot(t.Context(), req); !errors.Is(err, failed) {
				t.Fatalf("helper error lost: %v", err)
			}
			record := releaseRecord(t, s, req)
			if record.State != "releasing" || record.ReleaseParent == (FileIdentity{}) {
				t.Fatalf("recovery intent not durable: %+v", record)
			}
			if err := withActiveLinuxLease(t.Context(), s.config, record.Lease, func() error {
				t.Fatal("releasing lease admitted verification")
				return nil
			}); !errors.Is(err, ErrLease) {
				t.Fatalf("release did not revoke verification authority: %v", err)
			}
			s = restartReleaseFixture(t, s)
			authority.release = nil
			if err := s.releaseLeasedRoot(t.Context(), req); err != nil {
				t.Fatalf("restart recovery failed: %v", err)
			}
			wantCalls := int32(2)
			if record := releaseRecord(t, s, req); record.State != "released" || authority.calls.Load() != wantCalls {
				t.Fatalf("recovery did not finish exact intent: %+v calls=%d", record, authority.calls.Load())
			}
		})
	}
}

func TestWorkerReleaseRequiresHelperDurabilityAckForAnAbsentReleasingRoot(t *testing.T) {
	s, req, authority := releaseFixture(t, "ready")
	interrupted := errors.New("helper removal not acknowledged")
	authority.release = func(lease RootLease) error {
		if err := os.Remove(lease.Request.Root); err != nil {
			return err
		}
		return interrupted
	}
	if err := s.releaseLeasedRoot(t.Context(), req); !errors.Is(err, interrupted) {
		t.Fatal(err)
	}
	s = restartReleaseFixture(t, s)
	authority.release = func(RootLease) error { return interrupted }
	if err := s.releaseLeasedRoot(t.Context(), req); !errors.Is(err, interrupted) {
		t.Fatal("missing root bypassed helper acknowledgement")
	}
	if record := releaseRecord(t, s, req); record.State != "releasing" || authority.calls.Load() != 2 {
		t.Fatalf("unacknowledged removal became terminal: %+v", record)
	}
	authority.release = nil
	if err := s.releaseLeasedRoot(t.Context(), req); err != nil {
		t.Fatal(err)
	}
	if record := releaseRecord(t, s, req); record.State != "released" || authority.calls.Load() != 3 {
		t.Fatal("acknowledged retry did not close release")
	}
}

type failingReleaseStore struct {
	leaseStore
	state string
	err   error
}

func (s failingReleaseStore) withLocked(fn func(*leaseJournal, func() error) error) error {
	return s.leaseStore.withLocked(func(j *leaseJournal, save func() error) error {
		return fn(j, func() error {
			for _, record := range j.Records {
				if record.State == s.state {
					return s.err
				}
			}
			return save()
		})
	})
}

func TestWorkerReleaseHandlesJournalFailureWithoutLosingCleanup(t *testing.T) {
	for _, state := range []string{"releasing", "released"} {
		t.Run(state, func(t *testing.T) {
			s, req, authority := releaseFixture(t, "ready")
			failed := errors.New("journal write failed")
			s.store = failingReleaseStore{leaseStore: s.store, state: state, err: failed}
			if err := s.releaseLeasedRoot(t.Context(), req); !errors.Is(err, failed) {
				t.Fatalf("journal failure lost: %v", err)
			}
			wantState, wantCalls := "ready", int32(0)
			if state == "released" {
				wantState, wantCalls = "releasing", 1
			}
			if record := releaseRecord(t, s, req); record.State != wantState || authority.calls.Load() != wantCalls {
				t.Fatalf("unsafe operation ordering: %+v calls=%d", record, authority.calls.Load())
			}
			s = restartReleaseFixture(t, s)
			wantCalls = 1
			if state == "released" {
				wantCalls = 2
			}
			if err := s.releaseLeasedRoot(t.Context(), req); err != nil || authority.calls.Load() != wantCalls {
				t.Fatalf("journal retry lost cleanup: calls=%d err=%v", authority.calls.Load(), err)
			}
		})
	}
}

func TestWorkerReleaseRecoveryRejectsReplacedRootsAndParents(t *testing.T) {
	for _, replacement := range []string{"root", "symlink", "empty-parent", "parent-with-leased-root"} {
		t.Run(replacement, func(t *testing.T) {
			s, req, authority := releaseFixture(t, "pending")
			authority.release = func(RootLease) error { return errors.New("interrupted") }
			if err := s.releaseLeasedRoot(t.Context(), req); err == nil {
				t.Fatal("expected interrupted release")
			}
			if replacement == "root" || replacement == "symlink" {
				if err := os.Rename(req.Root, req.Root+"-original"); err != nil {
					t.Fatal(err)
				}
				var err error
				if replacement == "root" {
					err = os.Mkdir(req.Root, 0700)
				} else {
					err = os.Symlink(req.Root+"-original", req.Root)
				}
				if err != nil {
					t.Fatal(err)
				}
			} else {
				parent := s.config.StagingParent
				if err := os.Rename(parent, parent+"-original"); err != nil {
					t.Fatal(err)
				}
				if err := os.Mkdir(parent, 0700); err != nil {
					t.Fatal(err)
				}
				if replacement == "parent-with-leased-root" {
					if err := os.Rename(filepath.Join(parent+"-original", filepath.Base(req.Root)), req.Root); err != nil {
						t.Fatal(err)
					}
				}
			}
			s = restartReleaseFixture(t, s)
			authority.release = nil
			if err := s.releaseLeasedRoot(t.Context(), req); err == nil || authority.calls.Load() != 1 {
				t.Fatalf("replacement accepted during recovery: calls=%d err=%v", authority.calls.Load(), err)
			}
			if record := releaseRecord(t, s, req); record.State != "releasing" {
				t.Fatalf("ambiguous cleanup forgotten: %+v", record)
			}
		})
	}
}

func TestWorkerReleaseRecoveryRejectsForeignRequestAndCancellation(t *testing.T) {
	s, req, authority := releaseFixture(t, "pending")
	authority.release = func(RootLease) error { return errors.New("interrupted") }
	if err := s.releaseLeasedRoot(t.Context(), req); err == nil {
		t.Fatal("expected interrupted release")
	}
	authority.release = nil
	for _, edit := range []func(*Request){
		func(r *Request) { r.AttemptID += "-other" },
		func(r *Request) { r.WorkspaceID += "-other" },
		func(r *Request) { r.WorkspaceRoot += "-other" },
		func(r *Request) { r.WorkerUID++ },
		func(r *Request) { r.WorkerGID++ },
		func(r *Request) { r.Root += "-other" },
	} {
		other := req
		edit(&other)
		if err := s.releaseLeasedRoot(t.Context(), other); !errors.Is(err, ErrLease) {
			t.Fatalf("foreign request reused release intent: %v", err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := s.releaseLeasedRoot(ctx, req); err == nil || authority.calls.Load() != 1 {
		t.Fatalf("cancelled request dispatched cleanup: calls=%d err=%v", authority.calls.Load(), err)
	}
	if _, err := os.Stat(req.Root); err != nil {
		t.Fatalf("foreign or cancelled request removed root: %v", err)
	}
}

func TestWorkerReleaseJournalRejectsAmbiguousParentIdentity(t *testing.T) {
	for _, bad := range []struct {
		state  string
		parent FileIdentity
	}{
		{"releasing", FileIdentity{}},
		{"releasing", FileIdentity{Device: 1}},
		{"released", FileIdentity{Inode: 1}},
		{"ready", FileIdentity{Device: 1, Inode: 1}},
		{"pending", FileIdentity{Device: 1, Inode: 1}},
	} {
		t.Run(bad.state, func(t *testing.T) {
			s, req, _ := releaseFixture(t, "pending")
			if err := s.withLeases(func(j *leaseJournal, save func() error) error {
				record := j.Records[req.Root]
				record.State, record.ReleaseParent = bad.state, bad.parent
				j.Records[req.Root] = record
				return save()
			}); err != nil {
				t.Fatal(err)
			}
			if _, err := newLeaseStore(s.config); !errors.Is(err, ErrLease) {
				t.Fatalf("ambiguous parent accepted: %v", err)
			}
		})
	}
}

func TestWorkerReleaseSerializesDurableOutcomeAcrossServices(t *testing.T) {
	s, req, authority := releaseFixture(t, "pending")
	var removed atomic.Int32
	authority.release = func(lease RootLease) error {
		if err := os.Remove(lease.Request.Root); err != nil {
			return err
		}
		removed.Add(1)
		return nil
	}
	var wg sync.WaitGroup
	errorsOut := make(chan error, 8)
	for range 8 {
		other := restartReleaseFixture(t, s)
		wg.Go(func() { errorsOut <- other.releaseLeasedRoot(t.Context(), req) })
	}
	wg.Wait()
	close(errorsOut)
	for err := range errorsOut {
		if err != nil && !errors.Is(err, ErrLease) && !errors.Is(err, ErrUnsafePath) && !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("unexpected concurrent release error: %v", err)
		}
	}
	if record := releaseRecord(t, s, req); record.State != "released" || removed.Load() != 1 {
		t.Fatalf("concurrent release lost terminal outcome: %+v removed=%d", record, removed.Load())
	}
}
