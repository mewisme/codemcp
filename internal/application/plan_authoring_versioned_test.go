package application

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"testing"

	plandoc "go.mewis.me/codemcp/internal/plan"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

func TestCanonicalPlanAuthoringRejectsObsoleteInputsAndPreservesSiblingIsolation(t *testing.T) {
	service, _, item := newPlanAuthoringHarness(t)
	root := workspacestate.New(item.Path).PlansRoot()
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	tree := plandoc.PlanTree{
		Name: "tree-managed", Title: "Transport contract", Overview: "Preserve execution identity.",
		Worktree: plandoc.MainWorktreeID,
		Phases: []plandoc.TreePhase{{
			ID: "1A", Title: "Authorization", Tasks: []plandoc.TreeTask{{
				ID: "1A.1", Title: "Validate scope", Status: plandoc.TaskPending, DetailsRef: "authorization",
			}},
		}},
		Acceptance: []plandoc.TreeAcceptance{{ID: "A1", Title: "Audited owner", Status: plandoc.TaskPending}},
	}
	treeDoc, err := plandoc.NewV2CanonicalDocument(tree, "## Authorization\n\nOnly the owner may mutate state.")
	if err != nil {
		t.Fatal(err)
	}
	treePath := filepath.Join(root, "tree-managed.md")
	original := treeDoc.Render()
	if err := os.WriteFile(treePath, original, 0o600); err != nil {
		t.Fatal(err)
	}
	body, order := planAuthoringFixture(false)
	for _, dry := range []bool{true, false} {
		_, err = service.PlanAuthoringService.Write(t.Context(), PlanAuthoringRequest{
			WorkspaceID: item.ID, Mode: PlanUpdate, Name: "tree-managed",
			PlanContent: body, ImplementationOrder: order, ExpectedContentID: treeDoc.ContentID(), DryRun: dry,
		})
		if !errors.Is(err, ErrPlanInvalid) {
			t.Fatalf("obsolete authoring input was accepted (dry=%t): %v", dry, err)
		}
	}
	after, err := os.ReadFile(treePath)
	if err != nil || !bytes.Equal(after, original) {
		t.Fatalf("V2 source mutated by V1 request: %v", err)
	}
	if _, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanCreate, Name: "legacy-managed",
		PlanContent: body, ImplementationOrder: order,
	}); err != nil {
		t.Fatalf("V1 create with V2 sibling: %v", err)
	}
	legacyPath := filepath.Join(root, "legacy-managed.md")
	legacyData, err := os.ReadFile(legacyPath)
	if err != nil {
		t.Fatal(err)
	}
	legacyDoc, err := plandoc.ParseVersioned(legacyData)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanUpdate, Name: "legacy-managed",
		PlanContent: body, ImplementationOrder: order, ExpectedContentID: "sha256:stale",
	}); !errors.Is(err, ErrPlanStale) {
		t.Fatalf("V1 stale-write protection dropped: %v", err)
	}
	completedBody, completedOrder := planAuthoringFixture(true)
	updated, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: item.ID, Mode: PlanUpdate, Name: "legacy-managed",
		PlanContent: completedBody, ImplementationOrder: completedOrder,
		ExpectedContentID: legacyDoc.ContentID(),
	})
	if err != nil || updated.Status != plandoc.StatusCompleted || !updated.Archived {
		t.Fatalf("V1 update with V2 sibling: %#v, %v", updated, err)
	}
	after, err = os.ReadFile(treePath)
	if err != nil || !bytes.Equal(after, original) {
		t.Fatalf("V1 update mutated V2 sibling: %v", err)
	}
}

func TestVersionedPlanAuthoringRejectsMalformedVersionedHeaderRepair(t *testing.T) {
	service, _, item := newPlanAuthoringHarness(t)
	root := workspacestate.New(item.Path).PlansRoot()
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	name := "versioned-malformed"
	path := filepath.Join(root, name+".md")
	payload := []byte("---\nschema_version: 2\nname: [unterminated\n---\n\n## Contracts\n")
	if err := os.WriteFile(path, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256(payload)
	expectedID := "sha256:" + hex.EncodeToString(hash[:])
	body, order := planAuthoringFixture(false)
	for _, dry := range []bool{true, false} {
		_, err := service.Write(t.Context(), PlanAuthoringRequest{
			WorkspaceID: item.ID, Name: name, Mode: PlanUpdate,
			PlanContent: body, ImplementationOrder: order, ExpectedContentID: expectedID, DryRun: dry,
		})
		if !errors.Is(err, ErrPlanConflict) {
			t.Fatalf("malformed V2 downgraded (dry=%t): %v", dry, err)
		}
	}
	after, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(after, payload) {
		t.Fatalf("malformed versioned input changed: %v", err)
	}
}
