package plan

import (
	"errors"
	"strings"
	"testing"
)

func TestInterruptionSealRejectsConcurrentWriterAndDirectCheckpointCommit(t *testing.T) {
	state := t.TempDir()
	manager := NewExecutionManager()
	binding := leaseTestBinding("ws_a", MainWorktreeID, "incomplete-work", "1A")
	if _, err := manager.BindScoped("owner", binding, state); err != nil {
		t.Fatal(err)
	}
	end, err := manager.BeginMutation("owner", "ws_a", MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.SealInterruption("owner", "ws_a", MainWorktreeID, "incomplete-work", binding.BaselineContentID, "signed-receipt"); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("in-flight mutation was interrupted unsafely: %v", err)
	}
	end()
	if err := manager.SealInterruption("foreign", "ws_a", MainWorktreeID, "incomplete-work", binding.BaselineContentID, "signed-receipt"); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("foreign session signed owner checkpoint: %v", err)
	}
	if err := manager.SealInterruption("owner", "ws_a", MainWorktreeID, "incomplete-work", "sha256:"+strings.Repeat("b", 64), "signed-receipt"); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("stale revision was sealed: %v", err)
	}
	if err := manager.SealInterruption("owner", "ws_a", MainWorktreeID, "incomplete-work", binding.BaselineContentID, "signed-receipt"); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.BeginMutation("owner", "ws_a", MainWorktreeID); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("owner continued mutating after acknowledgement: %v", err)
	}
	if err := manager.CommitTaskCheckpointWorktree("owner", "ws_a", MainWorktreeID, "incomplete-work", binding.BaselineContentID, "sha256:"+strings.Repeat("b", 64), 0); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("direct checkpoint bypassed sealed epoch: %v", err)
	}
	if err := manager.AssertSealedInterruption("owner", "ws_a", MainWorktreeID, "wrong-receipt"); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("forged handoff receipt accepted: %v", err)
	}
	if err := manager.AssertSealedInterruption("owner", "ws_a", MainWorktreeID, "signed-receipt"); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.BindScoped("intruder", binding, state); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("competitor stole sealed lease: %v", err)
	}
	if !manager.ReleaseWorktree("owner", "ws_a", MainWorktreeID) {
		t.Fatal("trusted terminal release failed")
	}
	if manager.InterruptIsSealed("ws_a", MainWorktreeID) {
		t.Fatal("sealed marker remained after terminal release")
	}
	if _, err := manager.BindScoped("new-owner", binding, state); err != nil {
		t.Fatalf("safe handoff failed: %v", err)
	}
}

func TestInterruptedLeaseCrashRequiresManualRevocationAndFencesStaleAgent(t *testing.T) {
	state := t.TempDir()
	previous := NewExecutionManager()
	binding := leaseTestBinding("ws_a", MainWorktreeID, "crashed-work", "1A")
	if _, err := previous.BindScoped("stale-agent", binding, state); err != nil {
		t.Fatal(err)
	}
	if err := previous.SealInterruption("stale-agent", "ws_a", MainWorktreeID, "crashed-work", binding.BaselineContentID, "signed-receipt"); err != nil {
		t.Fatal(err)
	}
	restarted := NewExecutionManager()
	if _, err := restarted.BindScoped("replacement", binding, state); !errors.Is(err, ErrExecutionRecoveryRequired) {
		t.Fatalf("restart stole live epoch: %v", err)
	}
	if err := restarted.RecoverUncertainLease(state, "ws_a", MainWorktreeID, nil); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("automatic recovery succeeded: %v", err)
	}
	if err := previous.leases[executionWorktreeKey("ws_a", MainWorktreeID)].guard.Release(); err != nil {
		t.Fatal(err)
	}
	confirmed := 0
	if err := restarted.RecoverUncertainLease(state, "ws_a", MainWorktreeID, func() error { confirmed++; return nil }); err != nil {
		t.Fatal(err)
	}
	if confirmed != 1 {
		t.Fatalf("unexpected operator approvals: %d", confirmed)
	}
	if _, err := restarted.BindScoped("replacement", binding, state); err != nil {
		t.Fatal(err)
	}
	if err := previous.AssertSealedInterruption("stale-agent", "ws_a", MainWorktreeID, "signed-receipt"); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("stale agent still owned revoked epoch: %v", err)
	}
	if previous.ReleaseWorktree("stale-agent", "ws_a", MainWorktreeID) {
		t.Fatal("old agent removed replacement's marker")
	}
}
