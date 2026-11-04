package plan

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func historicalReconcileFixture(t *testing.T, name string, done bool) []byte {
	t.Helper()
	body, order := lifecycleFixture(done, done, done)
	body = strings.Replace(body, "Define the model.", "Define the model.\n- [X] Ambiguous archived work.", 1)
	original, err := ParseParts(body, order)
	if err != nil {
		t.Fatal(err)
	}
	original, err = original.WithArtifactMetadata(name, MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	return original.Render()
}

func TestReconcileHistoricalDoneArchivePreservesVerbatimSourceAndStatus(t *testing.T) {
	root := filepath.Join(t.TempDir(), "plans")
	for _, dir := range []string{DoneNamespace(), ArchiveNamespace()} {
		if err := os.MkdirAll(filepath.Join(root, dir), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, spec := range []struct {
		namespace string
		name      string
		done      bool
	}{
		{DoneNamespace(), "historical-done", true},
		{ArchiveNamespace(), "historical-archive", false},
	} {
		source := historicalReconcileFixture(t, spec.name, spec.done)
		path := filepath.Join(root, spec.namespace, spec.name+".md")
		if err := os.WriteFile(path, source, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := ReconcileWorkspacePlans(root); err != nil {
			t.Fatal(err)
		}
		converted, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Equal(converted, source) || !bytes.Contains(converted, source) {
			t.Fatalf("%s history was not converted losslessly", spec.namespace)
		}
		parsed, err := ParseVersioned(converted)
		if err != nil || parsed.SchemaVersion() != V2SchemaVersion {
			t.Fatalf("%s history not canonical: %v", spec.namespace, err)
		}
		original, err := ParseVersioned(source)
		if err != nil || original.Status() != parsed.Status() ||
			original.PhaseCount() != parsed.PhaseCount() ||
			original.CompletedPhaseCount() != parsed.CompletedPhaseCount() {
			t.Fatalf("%s history lost state parity: %v", spec.namespace, err)
		}
		if err := ReconcileWorkspacePlans(root); err != nil {
			t.Fatal(err)
		}
		repeated, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(repeated, converted) {
			t.Fatalf("%s history conversion not idempotent: %v", spec.namespace, err)
		}
	}
}

func TestReconcileDefersAutomaticConversionForActiveLeaseMarker(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "plans")
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	source := testWorkspacePlanDocument(t, false)
	path := filepath.Join(root, "leased-plan.md")
	if err := os.WriteFile(path, source, 0o600); err != nil {
		t.Fatal(err)
	}
	leaseDir := filepath.Join(base, "plan-execution-leases")
	if err := os.Mkdir(leaseDir, 0o700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(leaseDir, "main.lease")
	if err := os.WriteFile(marker, []byte("owned by active agent"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := ReconcileWorkspacePlans(root); err != nil {
		t.Fatal(err)
	}
	untouched, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(untouched, source) {
		t.Fatalf("active lease source was mutated: %v", err)
	}
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	if err := ReconcileWorkspacePlans(root); err != nil {
		t.Fatal(err)
	}
	converted, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(converted, source) {
		t.Fatal("safe post-lease reconciliation did not convert plan")
	}
	doc, err := ParseVersioned(converted)
	if err != nil || doc.SchemaVersion() != V2SchemaVersion {
		t.Fatalf("post-lease source is invalid: %v", err)
	}
}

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
	document, err := ParseVersioned(data)
	if err != nil {
		t.Fatal(err)
	}
	metadata, ok := document.Metadata()
	if !ok || metadata.Name != name || metadata.Worktree != worktree || metadata.Status != status ||
		document.Status() != status || document.SchemaVersion() != V2SchemaVersion {
		t.Fatalf("metadata=%#v ok=%v document_status=%q", metadata, ok, document.Status())
	}
}
