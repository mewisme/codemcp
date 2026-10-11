package plan

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestReconcileWorkspacePlansAddsMetadataAndArchivesCompletedPlans(t *testing.T) {
	plansRoot := filepath.Join(t.TempDir(), "plans")
	if err := os.MkdirAll(plansRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	active := testWorkspacePlanDocument(t, false)
	completed := testWorkspacePlanDocument(t, true)
	if err := os.WriteFile(filepath.Join(plansRoot, "active-plan.md"), active, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(plansRoot, "done-plan.md"), completed, 0o600); err != nil {
		t.Fatal(err)
	}

	const linkedID = "wt_0123456789abcdef0123456789abcdef"
	linkedScope, err := ScopeDirectory(linkedID)
	if err != nil {
		t.Fatal(err)
	}
	linkedRoot := filepath.Join(filepath.Dir(plansRoot), linkedScope)
	if err := os.MkdirAll(linkedRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(linkedRoot, "linked-done.md"), completed, 0o600); err != nil {
		t.Fatal(err)
	}

	if err := ReconcileWorkspacePlans(plansRoot); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(plansRoot, "done-plan.md")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("completed main plan remained active: %v", err)
	}
	if _, err := os.Stat(filepath.Join(linkedRoot, "linked-done.md")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("completed linked plan remained active: %v", err)
	}
	assertReconciledPlan(t, filepath.Join(plansRoot, "active-plan.md"), "active-plan", MainWorktreeID, StatusPending)
	assertReconciledPlan(t, filepath.Join(plansRoot, DoneNamespace(), "done-plan.md"), "done-plan", MainWorktreeID, StatusCompleted)
	assertReconciledPlan(t, filepath.Join(linkedRoot, DoneNamespace(), "linked-done.md"), "linked-done", linkedID, StatusCompleted)
	if err := ValidateWorkspaceState(plansRoot); err != nil {
		t.Fatalf("reconciled state invalid: %v", err)
	}
}

func TestReconcileWorkspacePlansRejectsSymlinkedArchiveOutsideScope(t *testing.T) {
	base := t.TempDir()
	plansRoot := filepath.Join(base, "plans")
	outside := filepath.Join(base, "outside")
	for _, dir := range []string{plansRoot, outside} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	planPath := filepath.Join(plansRoot, "completed-plan.md")
	completed := testWorkspacePlanDocument(t, true)
	if err := os.WriteFile(planPath, completed, 0o600); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(outside, "completed-plan.md")
	if err := os.WriteFile(sentinel, []byte("outside must not change"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(plansRoot, DoneNamespace())); err != nil {
		t.Skipf("symlinks not available: %v", err)
	}
	if err := ReconcileWorkspacePlans(plansRoot); err == nil {
		t.Fatal("symlinked completed-plan archive was accepted")
	}
	if data, err := os.ReadFile(sentinel); err != nil || string(data) != "outside must not change" {
		t.Fatalf("outside archive entry changed: %q, %v", data, err)
	}
	if data, err := os.ReadFile(planPath); err != nil || string(data) != string(completed) {
		t.Fatalf("source plan was lost after rejected archive: %q, %v", data, err)
	}
}

func TestReconcileWorkspacePlansRejectsSymlinkedWorktreeNamespace(t *testing.T) {
	base := t.TempDir()
	plansRoot := filepath.Join(base, "plans")
	outside := filepath.Join(base, "outside")
	for _, dir := range []string{plansRoot, outside} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(outside, filepath.Join(plansRoot, WorktreeNamespace())); err != nil {
		t.Skipf("symlinks not available: %v", err)
	}
	if err := ReconcileWorkspacePlans(plansRoot); err == nil {
		t.Fatal("symlinked worktree namespace was accepted")
	}
}

func assertReconciledPlan(t *testing.T, path, name, worktree string, status Status) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	document, err := Parse(data)
	if err != nil {
		t.Fatal(err)
	}
	metadata, ok := document.Metadata()
	if !ok || metadata.Name != name || metadata.Worktree != worktree || metadata.Status != status || document.Status() != status {
		t.Fatalf("metadata=%#v ok=%v document_status=%q", metadata, ok, document.Status())
	}
}
