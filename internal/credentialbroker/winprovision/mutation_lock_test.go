package winprovision

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

type lockingTestJournal struct {
	testJournal
	locked             bool
	locks, releases    int
	onLock             func()
	lockErr, unlockErr error
}

func (j *lockingTestJournal) LockMutation(context.Context) (func() error, error) {
	j.locks++
	if j.lockErr != nil {
		return nil, j.lockErr
	}
	j.locked = true
	if j.onLock != nil {
		j.onLock()
	}
	return func() error { j.releases++; j.locked = false; return j.unlockErr }, nil
}

func (j *lockingTestJournal) Append(ctx context.Context, record Record) error {
	if !j.locked {
		return ErrUnsafe
	}
	return j.testJournal.Append(ctx, record)
}

type lockingTestApprovals struct {
	testApprovals
	journal *lockingTestJournal
}

func (a *lockingTestApprovals) Consume(ctx context.Context, receipt Receipt) error {
	if !a.journal.locked {
		return ErrDenied
	}
	return a.testApprovals.Consume(ctx, receipt)
}

func TestProvisioningMutationLockEnclosesApprovalChangesAndRollback(t *testing.T) {
	for _, fail := range []bool{false, true} {
		b := newTestBackend(t)
		cfg := testConfig(t, b, Install)
		journal := &lockingTestJournal{}
		approvals := &lockingTestApprovals{journal: journal}
		cfg.Journal, cfg.Approvals = journal, approvals
		if fail {
			resources, _ := (Proposal{Operation: Install}).resources()
			b.failOn = resources[2].Name
		}
		result, err := Run(t.Context(), Proposal{Operation: Install}, cfg)
		if fail && !errors.Is(err, ErrUnsupported) || !fail && err != nil ||
			journal.locks != 1 || journal.releases != 1 || journal.locked || approvals.count != 1 {
			t.Fatalf("mutation escaped lock: fail=%t result=%+v err=%v journal=%+v", fail, result, err, journal)
		}
	}
}

func TestProvisioningRechecksInstanceAndReceiptAfterWaiting(t *testing.T) {
	for _, reason := range []string{"replacement", "expiry", "lock failure"} {
		t.Run(reason, func(t *testing.T) {
			b := newTestBackend(t)
			cfg := testConfig(t, b, Install)
			journal := &lockingTestJournal{}
			approvals := &lockingTestApprovals{journal: journal}
			cfg.Journal, cfg.Approvals = journal, approvals
			expected := ErrDenied
			switch reason {
			case "replacement":
				resources, _ := (Proposal{Operation: Install}).resources()
				for _, r := range resources {
					b.states[r.Name] = Observation{Exists: true, SafeAncestors: true, Managed: true,
						OwnerVerified: true, DescriptorVerified: true, IdentityVerified: true, ImageVerified: true,
						PolicyMatched: true, Stopped: true, Empty: true, Ownership: strings.Repeat("a", 64)}
				}
				cfg = testConfig(t, b, Uninstall)
				cfg.Journal, cfg.Approvals = journal, approvals
				journal.onLock = func() {
					state := b.states[resources[2].Name]
					state.Ownership = strings.Repeat("b", 64)
					b.states[resources[2].Name] = state
				}
				expected = ErrUnsafe
			case "expiry":
				now := cfg.Now()
				cfg.Now = func() time.Time { return now }
				journal.onLock = func() { now = now.Add(2 * time.Minute) }
			case "lock failure":
				journal.lockErr = ErrDenied
			}
			operation := Install
			if reason == "replacement" {
				operation = Uninstall
			}
			if _, err := Run(t.Context(), Proposal{Operation: operation}, cfg); !errors.Is(err, expected) ||
				len(b.mutations) != 0 || approvals.count != 0 || journal.locked {
				t.Fatalf("stale or unlocked operation admitted: %v mutations=%v approvals=%d", err, b.mutations, approvals.count)
			}
		})
	}
}

func TestProvisioningLockReleaseFailureRequiresReconciliation(t *testing.T) {
	b := newTestBackend(t)
	cfg := testConfig(t, b, Install)
	failure := errors.New("release failed")
	cfg.Journal = &lockingTestJournal{unlockErr: failure}
	result, err := Run(t.Context(), Proposal{Operation: Install}, cfg)
	if !errors.Is(err, failure) || !result.RequiresReconciliation {
		t.Fatalf("uncertain lock cleanup reported success: %+v %v", result, err)
	}
}

func TestProvisioningSimulationDoesNotAcquireMutationLock(t *testing.T) {
	b := newTestBackend(t)
	journal := &lockingTestJournal{}
	if _, err := Run(t.Context(), Proposal{Operation: Install}, Config{Backend: b, Journal: journal}); err != nil || journal.locks != 0 {
		t.Fatalf("simulation acquired mutation ownership: %v %d", err, journal.locks)
	}
}

func TestProvisioningRejectsMissingContextBeforeInspection(t *testing.T) {
	b := newTestBackend(t)
	b.onInspect = func(Resource) { t.Fatal("missing context reached OS inspection") }
	if _, err := Run(nil, Proposal{Operation: Install}, Config{Backend: b}); !errors.Is(err, ErrDenied) {
		t.Fatalf("missing execution context accepted: %v", err)
	}
}
