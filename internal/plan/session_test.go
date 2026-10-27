package plan

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestEndedSessionRequiresApprovedRecoveryWithoutRestart(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := NewExecutionManager()
	state := t.TempDir()
	binding := leaseTestBinding("ws_a", MainWorktreeID, "interrupted-work", "1")
	if _, err := manager.BindScoped("owner", binding, state); err != nil {
		t.Fatal(err)
	}
	other := leaseTestBinding("ws_b", MainWorktreeID, "independent-work", "1")
	if _, err := manager.BindScoped("other-owner", other, t.TempDir()); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(state, "plan-execution-leases", "main.lease")
	before, err := os.ReadFile(marker)
	if err != nil {
		t.Fatal(err)
	}
	manager.EndSession("owner")
	manager.EndSession("owner")
	if _, found := manager.LookupWorktree("owner", "ws_a", MainWorktreeID); found {
		t.Fatal("closed session retained a live binding")
	}
	if _, found := manager.LookupWorktree("other-owner", "ws_b", MainWorktreeID); !found {
		t.Fatal("unrelated owner was retired")
	}
	after, err := os.ReadFile(marker)
	if err != nil || string(before) != string(after) {
		t.Fatalf("transport close changed durable lease: %v", err)
	}
	if _, err := manager.BindScoped("replacement", binding, state); !errors.Is(err, ErrExecutionRecoveryRequired) {
		t.Fatalf("new owner bypassed recovery: %v", err)
	}
	if err := manager.RecoverUncertainLease(state, "ws_a", MainWorktreeID, func() error { return errors.New("denied") }); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("operator denial bypassed: %v", err)
	}
	if err := manager.RecoverUncertainLease(state, "ws_a", MainWorktreeID, func() error { return nil }); err != nil {
		t.Fatalf("same-runtime approved recovery failed: %v", err)
	}
	if _, err := manager.BindScoped("replacement", binding, state); err != nil {
		t.Fatalf("replacement could not bind: %v", err)
	}
	if _, err := manager.BindScoped("owner", binding, state); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("closed identity rebound: %v", err)
	}
	if _, err := manager.BeginMutation("owner", "unleased-workspace", MainWorktreeID); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("closed identity admitted an unowned mutation: %v", err)
	}
	if err := manager.AssertMutationAdmission("owner", "unleased-workspace", MainWorktreeID); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("closed identity passed admission: %v", err)
	}
	if _, err := manager.BeginScopedSchedulingMutation("owner", "ws_b", MainWorktreeID, "", "another-plan"); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("closed identity changed scheduling: %v", err)
	}
	manager.EndSession("replacement")
	manager.EndSession("other-owner")
}

func TestEndedSessionRetainsLockUntilMutationsDrain(t *testing.T) {
	for _, scheduling := range []bool{false, true} {
		t.Run(map[bool]string{false: "owner-mutation", true: "other-session-scheduling"}[scheduling], func(t *testing.T) {
			t.Setenv("CM_CONFIG_DIR", t.TempDir())
			manager := NewExecutionManager()
			state := t.TempDir()
			binding := leaseTestBinding("ws_a", MainWorktreeID, "pending-write", "1")
			if _, err := manager.BindScoped("owner", binding, state); err != nil {
				t.Fatal(err)
			}
			var finish func()
			var err error
			if scheduling {
				finish, err = manager.BeginScopedSchedulingMutation("scheduler", "ws_a", MainWorktreeID, state, "another-plan")
			} else {
				finish, err = manager.BeginScopedMutation("owner", "ws_a", MainWorktreeID, state)
			}
			if err != nil {
				t.Fatal(err)
			}
			defer finish()
			manager.EndSession("owner")
			if len(manager.WorktreeBindings("ws_a", MainWorktreeID)) != 1 {
				t.Fatal("binding retired before mutation drained")
			}
			if err := manager.AssertWorktreeLease("owner", "ws_a", MainWorktreeID); !errors.Is(err, ErrExecutionBindingConflict) {
				t.Fatalf("ended owner retained execution authority: %v", err)
			}
			fresh := NewExecutionManager()
			if err := fresh.RecoverUncertainLease(state, "ws_a", MainWorktreeID, func() error { return nil }); !errors.Is(err, ErrExecutionBindingConflict) {
				t.Fatalf("in-flight OS lock was released: %v", err)
			}
			if _, err := manager.BeginScopedSchedulingMutation("scheduler", "ws_a", MainWorktreeID, state, "another-plan"); !errors.Is(err, ErrExecutionBindingConflict) {
				t.Fatalf("new scheduling mutation admitted after close: %v", err)
			}
			finish()
			finish()
			if len(manager.WorktreeBindings("ws_a", MainWorktreeID)) != 0 {
				t.Fatal("drained session retained binding")
			}
			if err := manager.RecoverUncertainLease(state, "ws_a", MainWorktreeID, func() error { return nil }); err != nil {
				t.Fatalf("drained lease could not be recovered: %v", err)
			}
		})
	}
}
