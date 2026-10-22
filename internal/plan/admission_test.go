package plan

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func leaseTestBinding(workspace, worktree, name, phase string) ExecutionBinding {
	return ExecutionBinding{
		WorkspaceID: workspace, WorktreeID: worktree, PlanName: name,
		SchemaVersion:     V2SchemaVersion,
		BaselineContentID: "sha256:" + strings.Repeat("a", 64),
		Phase:             Phase{ID: phase, Title: "Validated work"},
	}
}

func TestFailedNewLeaseMarkerDoesNotBlockAdmission(t *testing.T) {
	for _, failure := range []string{"write", "sync", "close"} {
		t.Run(failure, func(t *testing.T) {
			state := t.TempDir()
			previous := persistNewLeaseMarker
			t.Cleanup(func() { persistNewLeaseMarker = previous })
			failed := errors.New("injected " + failure + " failure")
			persistNewLeaseMarker = func(file *os.File, token string) error {
				switch failure {
				case "write":
					return errors.Join(failed, file.Close())
				case "sync":
					_, _ = file.WriteString(token + "\n")
					return errors.Join(failed, file.Close())
				default:
					_, _ = file.WriteString(token + "\n")
					_ = file.Sync()
					_ = file.Close()
					return failed
				}
			}
			manager := NewExecutionManager()
			binding := leaseTestBinding("ws_a", MainWorktreeID, "failure", "1A")
			if _, err := manager.BindScoped("first", binding, state); !errors.Is(err, failed) {
				t.Fatalf("lost marker persistence error: %v", err)
			}
			marker := filepath.Join(state, "plan-execution-leases", "main.lease")
			if _, err := os.Lstat(marker); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("orphan marker: %v", err)
			}
			persistNewLeaseMarker = previous
			if _, err := manager.BindScoped("second", binding, state); err != nil {
				t.Fatalf("failure prevented fresh admission: %v", err)
			}
		})
	}
}

func TestFailedLeaseMarkerPreservesReplacement(t *testing.T) {
	state := t.TempDir()
	previous := persistNewLeaseMarker
	t.Cleanup(func() { persistNewLeaseMarker = previous })
	failure := errors.New("persist failed")
	persistNewLeaseMarker = func(file *os.File, token string) error {
		path := file.Name()
		if err := file.Close(); err != nil {
			return err
		}
		if err := os.Rename(path, path+".previous"); err != nil {
			return err
		}
		if err := os.WriteFile(path, []byte("replacement"), 0600); err != nil {
			return err
		}
		return failure
	}
	binding := leaseTestBinding("ws_a", MainWorktreeID, "replacement", "1A")
	_, err := NewExecutionManager().BindScoped("first", binding, state)
	if !errors.Is(err, failure) || !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("expected joined persistence and replacement errors, got %v", err)
	}
	marker := filepath.Join(state, "plan-execution-leases", "main.lease")
	if data, err := os.ReadFile(marker); err != nil || string(data) != "replacement" {
		t.Fatalf("replacement marker was removed: %q %v", data, err)
	}
}

func TestWorktreeLeaseOneWriterAndUnrelatedWorktreesRemainIndependent(t *testing.T) {
	state := t.TempDir()
	manager := NewExecutionManager()
	first := leaseTestBinding("ws_a", MainWorktreeID, "first", "1A")
	other := leaseTestBinding("ws_a", MainWorktreeID, "second", "1A")
	if _, err := manager.BindScoped("session-one", first, state); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.BindScoped("session-one", first, state); err != nil {
		t.Fatalf("idempotent lease: %v", err)
	}
	if _, err := manager.BindScoped("session-two", other, state); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("second owner acquired same worktree: %v", err)
	}
	if err := manager.AssertMutationAdmission("session-two", "ws_a", MainWorktreeID); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("unbound session changed owner worktree: %v", err)
	}
	if err := manager.AssertMutationAdmission("session-one", "ws_a", MainWorktreeID); err != nil {
		t.Fatal(err)
	}
	foreign := leaseTestBinding("ws_a", "wt_0123456789abcdef0123456789abcdef", "other-worktree", "1A")
	if _, err := manager.BindScoped("session-two", foreign, state); err != nil {
		t.Fatalf("independent worktree was blocked: %v", err)
	}
	workspace := leaseTestBinding("ws_b", MainWorktreeID, "unrelated", "1A")
	if _, err := manager.BindScoped("session-three", workspace, t.TempDir()); err != nil {
		t.Fatalf("independent workspace was blocked: %v", err)
	}
	if !manager.ReleaseWorktree("session-one", "ws_a", MainWorktreeID) {
		t.Fatal("trusted terminal release failed")
	}
	if _, err := manager.BindScoped("session-two", other, state); err != nil {
		t.Fatalf("new owner denied after release: %v", err)
	}
	if _, ok := manager.LookupWorktree("session-one", "ws_a", MainWorktreeID); ok {
		t.Fatal("stale owner kept active binding")
	}
}

func TestWorktreeLeaseRestartFencesUnknownOwnerUntilExplicitRecovery(t *testing.T) {
	state := t.TempDir()
	first := NewExecutionManager()
	binding := leaseTestBinding("ws_a", MainWorktreeID, "original", "1A")
	if _, err := first.BindScoped("original-session", binding, state); err != nil {
		t.Fatal(err)
	}
	restarted := NewExecutionManager()
	if _, err := restarted.BindScoped("new-session", binding, state); !errors.Is(err, ErrExecutionRecoveryRequired) {
		t.Fatalf("restart inferred owner without proof: %v", err)
	}
	if _, ok := restarted.LookupWorktree("new-session", "ws_a", MainWorktreeID); ok {
		t.Fatal("restart synthesized execution authority")
	}
	if !first.ReleaseWorktree("original-session", "ws_a", MainWorktreeID) {
		t.Fatal("original confirmed terminal release failed")
	}
	if _, err := restarted.BindScoped("new-session", binding, state); err != nil {
		t.Fatalf("clean released lease cannot recover: %v", err)
	}
}

func TestWorktreeLeaseTamperingFencesCheckpointsAndTerminalRelease(t *testing.T) {
	state := t.TempDir()
	manager := NewExecutionManager()
	binding := leaseTestBinding("ws_a", MainWorktreeID, "guarded", "1A")
	if _, err := manager.BindScoped("owned", binding, state); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(state, "plan-execution-leases", "main.lease")
	if err := os.WriteFile(file, []byte(strings.Repeat("f", 64)+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := manager.AssertWorktreeLease("owned", "ws_a", MainWorktreeID); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("tampered lease retained authority: %v", err)
	}
	if err := manager.CommitTaskCheckpointWorktree("owned", "ws_a", MainWorktreeID, "guarded", binding.BaselineContentID, "sha256:"+strings.Repeat("b", 64), 1); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("tampered epoch wrote checkpoint: %v", err)
	}
	if manager.ReleaseWorktree("owned", "ws_a", MainWorktreeID) {
		t.Fatal("stale epoch freed another owner's lease")
	}
	if _, err := NewExecutionManager().BindScoped("new-owner", binding, state); !errors.Is(err, ErrExecutionRecoveryRequired) {
		t.Fatalf("tampered marker allowed unsafe restart: %v", err)
	}
}

func TestWorktreeLeaseRejectsReplacedOwnerLock(t *testing.T) {
	state := t.TempDir()
	manager := NewExecutionManager()
	binding := leaseTestBinding("ws_a", MainWorktreeID, "guarded", "1A")
	if _, err := manager.BindScoped("owner", binding, state); err != nil {
		t.Fatal(err)
	}
	lockPath := filepath.Join(state, "plan-execution-leases", "main.owner.lock")
	if err := os.Rename(lockPath, lockPath+".previous"); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(state, "plan-execution-leases", "main.lease")
	content, err := os.ReadFile(marker)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(lockPath, []byte(leaseOwnerDigest(strings.TrimSpace(string(content)))), 0600); err != nil {
		t.Fatal(err)
	}
	if err := manager.AssertWorktreeLease("owner", "ws_a", MainWorktreeID); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("replaced owner lock retained execution authority: %v", err)
	}
	if manager.ReleaseWorktree("owner", "ws_a", MainWorktreeID) {
		t.Fatal("replaced owner lock permitted terminal release")
	}
}

func TestWorktreePhaseReceiptRequiresOwnedVerifiedClosure(t *testing.T) {
	state := t.TempDir()
	manager := NewExecutionManager()
	binding := leaseTestBinding("ws_a", MainWorktreeID, "continuous", "1A")
	if _, err := manager.BindScoped("session", binding, state); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.VerifiedPhaseClosureReceipt("session", "ws_a", MainWorktreeID); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("open phase produced closure receipt: %v", err)
	}
	if err := manager.CommitTaskCheckpointWorktree("session", "ws_a", MainWorktreeID, "continuous", binding.BaselineContentID, "sha256:"+strings.Repeat("b", 64), 1); err != nil {
		t.Fatal(err)
	}
	receipt, err := manager.VerifiedPhaseClosureReceipt("session", "ws_a", MainWorktreeID)
	if err != nil || !strings.HasPrefix(receipt, "sha256:") || len(receipt) != 71 {
		t.Fatalf("missing authenticated receipt: %q %v", receipt, err)
	}
	if _, err := manager.VerifiedPhaseClosureReceipt("other-session", "ws_a", MainWorktreeID); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("other session forged receipt: %v", err)
	}
	if !manager.ReleaseWorktree("session", "ws_a", MainWorktreeID) {
		t.Fatal("closure release failed")
	}
	if _, err := manager.VerifiedPhaseClosureReceipt("session", "ws_a", MainWorktreeID); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("released receipt remained valid: %v", err)
	}
}

func TestWorktreeLeaseRecoveryRequiresAuthenticatedOperatorAndNoLiveOwner(t *testing.T) {
	state := t.TempDir()
	first := NewExecutionManager()
	binding := leaseTestBinding("ws_a", MainWorktreeID, "failed-runtime", "1A")
	if _, err := first.BindScoped("stale-runtime", binding, state); err != nil {
		t.Fatal(err)
	}
	newRuntime := NewExecutionManager()
	denied := errors.New("operator has not verified old runtime is stopped")
	if err := newRuntime.RecoverUncertainLease(state, "ws_a", MainWorktreeID, nil); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("unsigned recovery succeeded: %v", err)
	}
	if err := newRuntime.RecoverUncertainLease(state, "ws_a", MainWorktreeID, func() error { return denied }); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("operator denial bypassed: %v", err)
	}
	if _, err := newRuntime.BindScoped("new-runtime", binding, state); !errors.Is(err, ErrExecutionRecoveryRequired) {
		t.Fatalf("denied recovery removed epoch: %v", err)
	}
	if err := first.RecoverUncertainLease(state, "ws_a", MainWorktreeID, func() error { return nil }); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("live owner revoked itself: %v", err)
	}
	if err := newRuntime.RecoverUncertainLease(state, "ws_a", MainWorktreeID, func() error { return nil }); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("live owner lock was bypassed: %v", err)
	}
	if err := first.leases[executionWorktreeKey("ws_a", MainWorktreeID)].guard.Release(); err != nil {
		t.Fatal(err)
	}
	confirmed := 0
	if err := newRuntime.RecoverUncertainLease(state, "ws_a", MainWorktreeID, func() error { confirmed++; return nil }); err != nil {
		t.Fatalf("operator confirmed recovery failed: %v", err)
	}
	if confirmed != 1 {
		t.Fatalf("operator invoked %d times", confirmed)
	}
	if err := first.AssertWorktreeLease("stale-runtime", "ws_a", MainWorktreeID); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("old runtime continued with revoked epoch: %v", err)
	}
	if _, err := newRuntime.BindScoped("new-runtime", binding, state); err != nil {
		t.Fatalf("new epoch could not be created after verified recovery: %v", err)
	}
	if first.ReleaseWorktree("stale-runtime", "ws_a", MainWorktreeID) {
		t.Fatal("stale runtime removed new execution marker")
	}
}

func TestWorktreeLeaseCannotReleaseOrTransferDuringInFlightMutation(t *testing.T) {
	manager := NewExecutionManager()
	state := t.TempDir()
	first := leaseTestBinding("ws_a", MainWorktreeID, "in-flight", "1A")
	finish, err := manager.BeginMutation("writer", "ws_a", MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.BindScoped("owner", first, state); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("lease acquired during unowned writer: %v", err)
	}
	finish()
	if _, err := manager.BindScoped("owner", first, state); err != nil {
		t.Fatal(err)
	}
	end, err := manager.BeginMutation("owner", "ws_a", MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.AssertTerminalReleaseReady("owner", "ws_a", MainWorktreeID); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("agent completion attempted while CAS mutation was running: %v", err)
	}
	if manager.ReleaseWorktree("owner", "ws_a", MainWorktreeID) {
		t.Fatal("worktree lease released during canonical progress mutation")
	}
	if _, err := manager.BindScoped("other", first, state); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("competing agent stole lease during mutation: %v", err)
	}
	end()
	if err := manager.AssertTerminalReleaseReady("owner", "ws_a", MainWorktreeID); err != nil {
		t.Fatal(err)
	}
	if !manager.ReleaseWorktree("owner", "ws_a", MainWorktreeID) {
		t.Fatal("terminal release after mutation failed")
	}
}

func TestRecoveryRejectsMalformedUncertainLeaseBeforeAuthorization(t *testing.T) {
	for _, token := range []string{
		strings.Repeat("z", 64),
		strings.Repeat("A", 64),
		strings.Repeat("a", 63),
		strings.Repeat("a", 64) + "\n\n",
	} {
		t.Run(token[:2], func(t *testing.T) {
			state := t.TempDir()
			directory := filepath.Join(state, "plan-execution-leases")
			if err := os.MkdirAll(directory, 0700); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(directory, MainWorktreeID+".lease")
			if err := os.WriteFile(path, []byte(token), 0600); err != nil {
				t.Fatal(err)
			}
			approved := false
			err := NewExecutionManager().RecoverUncertainLease(state, "ws_a", MainWorktreeID, func() error {
				approved = true
				return nil
			})
			if !errors.Is(err, ErrExecutionBindingConflict) || approved {
				t.Fatalf("malformed lease accepted: err=%v, approved=%t", err, approved)
			}
			data, err := os.ReadFile(path)
			if err != nil || string(data) != token {
				t.Fatalf("malformed lease changed after denial: %v", err)
			}
		})
	}
}

func TestRecoveryRejectsMarkerReplacementDuringAuthorization(t *testing.T) {
	for _, replacement := range []string{"new-file", "same-file"} {
		t.Run(replacement, func(t *testing.T) {
			state := t.TempDir()
			directory := filepath.Join(state, "plan-execution-leases")
			if err := os.MkdirAll(directory, 0700); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(directory, MainWorktreeID+".lease")
			initial := strings.Repeat("a", 64) + "\n"
			replaced := strings.Repeat("b", 64) + "\n"
			if err := os.WriteFile(path, []byte(initial), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(directory, MainWorktreeID+".owner.lock"), []byte(leaseOwnerDigest(strings.Repeat("a", 64))), 0600); err != nil {
				t.Fatal(err)
			}
			called := false
			err := NewExecutionManager().RecoverUncertainLease(state, "ws_a", MainWorktreeID, func() error {
				called = true
				if replacement == "new-file" {
					if err := os.Rename(path, path+".old"); err != nil {
						return err
					}
				}
				return os.WriteFile(path, []byte(replaced), 0600)
			})
			if !errors.Is(err, ErrExecutionBindingConflict) || !called {
				t.Fatalf("replaced lease authorization was not revalidated: err=%v callback=%t", err, called)
			}
			data, err := os.ReadFile(path)
			if err != nil || string(data) != replaced {
				t.Fatalf("replaced lease was deleted or overwritten: %v", err)
			}
		})
	}
}

func TestRecoveryRequiresOwnedLockEvidenceAndAllowsReentrantAuthorization(t *testing.T) {
	state := t.TempDir()
	directory := filepath.Join(state, "plan-execution-leases")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	token := strings.Repeat("a", 64)
	marker := filepath.Join(directory, MainWorktreeID+".lease")
	if err := os.WriteFile(marker, []byte(token+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	manager := NewExecutionManager()
	approved := false
	if err := manager.RecoverUncertainLease(state, "ws_a", MainWorktreeID, func() error {
		approved = true
		return errors.New("operator declined recovery")
	}); !errors.Is(err, ErrExecutionBindingConflict) || !approved {
		t.Fatalf("unattributed marker bypassed operator decision: %v, called=%t", err, approved)
	}
	if _, err := os.Lstat(marker); err != nil {
		t.Fatalf("denied recovery revoked unattributed marker: %v", err)
	}
	approved = false
	lockPath := filepath.Join(directory, MainWorktreeID+".owner.lock")
	if err := os.WriteFile(lockPath, []byte(strings.Repeat("f", 64)), 0600); err != nil {
		t.Fatal(err)
	}
	if err := manager.RecoverUncertainLease(state, "ws_a", MainWorktreeID, func() error {
		approved = true
		return nil
	}); !errors.Is(err, ErrExecutionBindingConflict) || approved {
		t.Fatalf("unmatched owner metadata was trusted: %v, called=%t", err, approved)
	}
	if err := os.WriteFile(lockPath, []byte(leaseOwnerDigest(token)), 0600); err != nil {
		t.Fatal(err)
	}
	if err := manager.RecoverUncertainLease(state, "ws_a", MainWorktreeID, func() error {
		if got := manager.WorktreeBindings("ws_a", MainWorktreeID); len(got) != 0 {
			t.Fatalf("unexpected ownership during authorization: %v", got)
		}
		approved = true
		return nil
	}); err != nil || !approved {
		t.Fatalf("reentrant approved recovery failed: %v approved=%t", err, approved)
	}
}

func TestOperatorRecoveryOfLegacyUnattributedLease(t *testing.T) {
	state := t.TempDir()
	directory := filepath.Join(state, "plan-execution-leases")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(directory, MainWorktreeID+".lease")
	token := strings.Repeat("a", 64)
	if err := os.WriteFile(marker, []byte(token+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	manager := NewExecutionManager()
	called := 0
	err := manager.RecoverUncertainLeaseWithAudit(state, "ws_a", MainWorktreeID, func() (LeaseRecoveryAudit, error) {
		called++
		return LeaseRecoveryAudit{Actor: "local-operator", ApprovalID: "approval_123", Rationale: "Verified previous runtime terminated"}, nil
	})
	if err != nil || called != 1 {
		t.Fatalf("operator-approved legacy recovery failed: err=%v called=%d", err, called)
	}
	if _, err := os.Lstat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unattributed marker remained after recovery: %v", err)
	}
	journal, err := os.ReadFile(filepath.Join(directory, "recovery-audit.jsonl"))
	if err != nil || !strings.Contains(string(journal), `"provenance":"unattributed"`) ||
		!strings.Contains(string(journal), "local-operator") || !strings.Contains(string(journal), "approval_123") ||
		!strings.Contains(string(journal), "lease_revoked") || strings.Contains(string(journal), token) {
		t.Fatalf("unattributed recovery audit invalid: %v %s", err, journal)
	}
	if _, err := manager.BindScoped("new-session", leaseTestBinding("ws_a", MainWorktreeID, "new-owner", "1A"), state); err != nil {
		t.Fatalf("new session denied after legacy recovery: %v", err)
	}
}
