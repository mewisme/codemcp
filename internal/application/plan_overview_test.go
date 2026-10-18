package application

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"strings"
	"testing"

	plan "go.mewis.me/codemcp/internal/plan"
)

func TestV2AuthoringPromotesExistingPhaseContextWithoutLosingCASOrTaskState(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	tree := v2AuthoringFixture()
	create := PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "preserve-phase-context",
		SchemaVersion: plan.V2SchemaVersion, PlanTree: &tree, Details: v2AuthoringDetails,
	}
	created, err := service.Write(context.Background(), create)
	if err != nil {
		t.Fatal(err)
	}
	original, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	needle := "title: Authorize requests"
	position := strings.Index(string(original), needle)
	if position < 0 {
		t.Fatal("expected canonical phase title")
	}
	lineStart := strings.LastIndex(string(original[:position]), "\n") + 1
	indent := string(original[lineStart:position])
	patched := bytes.Replace(original, []byte(needle), []byte(needle+"\n"+indent+"overview: Keep trusted access semantics across updates."), 1)
	if err := os.WriteFile(created.Path, patched, 0o600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(patched)
	expected := "sha256:" + hex.EncodeToString(sum[:])
	req := create
	req.Mode = PlanUpdate
	req.ExpectedContentID = expected
	preview := req
	preview.DryRun = true
	projected, err := service.Write(context.Background(), preview)
	if err != nil {
		t.Fatalf("legacy read-only preview: %v", err)
	}
	before, err := os.ReadFile(created.Path)
	if err != nil || !bytes.Equal(before, patched) {
		t.Fatal("preview mutated the legacy document")
	}
	revised, err := service.Write(context.Background(), req)
	if err != nil {
		t.Fatalf("canonical CAS update: %v", err)
	}
	if revised.ContentID != projected.ContentID {
		t.Fatal("preview and committed ID diverged")
	}
	after, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(string(after), "\noverview:") != 1 || !bytes.Contains(after, []byte("Keep trusted access semantics across updates.")) {
		t.Fatal("legacy phase overview was not preserved in semantic details")
	}
	parsed, err := plan.ParseVersioned(after)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.PhaseCount() != 2 || parsed.CompletedPhaseCount() != 0 {
		t.Fatal("phase ordering or progress was changed by overview rewrite")
	}
}
