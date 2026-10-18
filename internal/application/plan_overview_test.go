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

func TestV2AuthoringRejectsNestedDescriptionInjectedIntoCanonicalDocument(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	tree := v2AuthoringFixture()
	req := PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "strict-content-references",
		SchemaVersion: plan.V2SchemaVersion, PlanTree: &tree, Details: v2AuthoringDetails,
	}
	created, err := service.Write(context.Background(), req)
	if err != nil {
		t.Fatal(err)
	}
	original, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	content := string(original)
	marker := "id: 1A"
	if !strings.Contains(content, marker) {
		marker = "id: \"1A\""
	}
	position := strings.Index(content, marker)
	if position < 0 {
		t.Fatal("missing typed phase identity")
	}
	start := strings.LastIndex(content[:position], "\n") + 1
	indent := strings.Repeat(" ", position-start)
	patched := bytes.Replace(original, []byte(marker), []byte(marker+"\n"+indent+"overview: Cannot live inside phase schema"), 1)
	if err := os.WriteFile(created.Path, patched, 0o600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(patched)
	req.Mode = PlanUpdate
	req.ExpectedContentID = "sha256:" + hex.EncodeToString(sum[:])
	req.DryRun = true
	if _, err := service.Write(context.Background(), req); err == nil {
		t.Fatal("nested descriptive schema was silently accepted")
	}
	after, err := os.ReadFile(created.Path)
	if err != nil || !bytes.Equal(after, patched) {
		t.Fatal("malformed input mutated during denied CAS")
	}
}
