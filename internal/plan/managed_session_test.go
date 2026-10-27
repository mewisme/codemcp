package plan

import (
	"errors"
	"sync"
	"testing"
)

func TestManagedAttemptRetirementPreservesOtherGenerationsAndDrainsMutations(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := NewExecutionManager()
	state := t.TempDir()
	binding := leaseTestBinding("ws_a", MainWorktreeID, "interrupted-work", "1")
	if err := manager.BindManagedSession("old", "agent_a", 1); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.BindScoped("old", binding, state); err != nil {
		t.Fatal(err)
	}
	for _, owner := range []struct {
		session, agent, workspace string
		generation                uint64
	}{
		{"replacement", "agent_a", "ws_b", 2},
		{"other-agent", "agent_b", "ws_c", 1},
	} {
		if err := manager.BindManagedSession(owner.session, owner.agent, owner.generation); err != nil {
			t.Fatal(err)
		}
		if _, err := manager.Bind(owner.session, leaseTestBinding(owner.workspace, MainWorktreeID, "independent-work", "1")); err != nil {
			t.Fatal(err)
		}
	}
	finish, err := manager.BeginScopedMutation("old", "ws_a", MainWorktreeID, state)
	if err != nil {
		t.Fatal(err)
	}
	defer finish()
	manager.EndManagedAttempt("agent_a", 1)
	if err := manager.AssertWorktreeLease("old", "ws_a", MainWorktreeID); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("revoked attempt retained authority: %v", err)
	}
	if err := NewExecutionManager().RecoverUncertainLease(state, "ws_a", MainWorktreeID, func() error { return nil }); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("lock retired before mutation drained: %v", err)
	}
	finish()
	if _, err := manager.BindScoped("new-owner", binding, state); !errors.Is(err, ErrExecutionRecoveryRequired) {
		t.Fatalf("retirement bypassed explicit recovery: %v", err)
	}
	if err := manager.RecoverUncertainLease(state, "ws_a", MainWorktreeID, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.BindScoped("new-owner", binding, state); err != nil {
		t.Fatal(err)
	}
	manager.EndManagedAttempt("agent_a", 1)
	for session, workspace := range map[string]string{"new-owner": "ws_a", "replacement": "ws_b", "other-agent": "ws_c"} {
		if err := manager.AssertWorktreeLease(session, workspace, MainWorktreeID); err != nil {
			t.Fatalf("late old-generation cleanup retired %s: %v", session, err)
		}
	}
	if err := manager.BindManagedSession("late-session", "agent_a", 1); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("late registration restored retired attempt: %v", err)
	}
	if _, err := manager.Bind("old", binding); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("old session rebound after recovery: %v", err)
	}
	manager.EndSession("new-owner")
}

func TestManagedSessionRegistrationRacesRetirement(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for range 32 {
		manager := NewExecutionManager()
		var group sync.WaitGroup
		group.Go(func() {
			if err := manager.BindManagedSession("session", "agent", 1); err == nil {
				_, _ = manager.Bind("session", leaseTestBinding("ws_a", MainWorktreeID, "pending-work", "1"))
			}
		})
		group.Go(func() { manager.EndManagedAttempt("agent", 1) })
		group.Wait()
		if len(manager.WorktreeBindings("ws_a", MainWorktreeID)) != 0 {
			t.Fatal("registration racing retirement left a live owner")
		}
		if err := manager.BindManagedSession("late", "agent", 1); !errors.Is(err, ErrExecutionBindingConflict) {
			t.Fatalf("retired attempt was re-registered: %v", err)
		}
	}
}
