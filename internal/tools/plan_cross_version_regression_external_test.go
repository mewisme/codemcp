package tools_test

import (
	"bytes"
	"context"
	"os"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/projectcontext"
	"go.mewis.me/codemcp/internal/tools"
)

func TestMixedVersionQueuePreviewAndMigrationRemainReadOnly(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	body, order := agentPlanFixture(false)
	legacy, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "legacy-compatible",
		"plan_content": body, "implementation_order": order,
	})
	if err != nil || legacy.IsError {
		t.Fatalf("legacy create: %v %#v", err, legacy)
	}
	legacyArtifact := legacy.StructuredContent.(application.PlanAuthoringResult)
	tree := v2ToolTree()
	tree.Scheduling.Priority = plandoc.PriorityP1
	modern, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", "modern-compatible", "", tree))
	if err != nil || modern.IsError {
		t.Fatalf("modern create: %v %#v", err, modern)
	}
	modernArtifact := modern.StructuredContent.(application.PlanAuthoringResult)
	beforeLegacy, err := os.ReadFile(legacyArtifact.Path)
	if err != nil {
		t.Fatal(err)
	}
	beforeModern, err := os.ReadFile(modernArtifact.Path)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		queue, err := runtime.Call(context.Background(), tools.PreviewPlanQueueToolName, map[string]any{"workspace_id": workspaceID})
		if err != nil || queue.IsError {
			t.Fatalf("mixed queue preview: %v %#v", err, queue)
		}
		result := queue.StructuredContent.(projectcontext.PlanQueuePreview)
		if !result.ScanComplete || !result.AdmissionAllowed || result.Recommended != "modern-compatible" || len(result.Candidates) != 2 {
			t.Fatalf("mixed queue inferred wrong priority: %#v", result)
		}
		migration, err := runtime.Call(context.Background(), tools.MigratePlanToolName, map[string]any{
			"workspace_id": workspaceID, "name": "legacy-compatible", "expected_content_id": legacyArtifact.ContentID, "dry_run": true,
		})
		if err != nil || migration.IsError {
			t.Fatalf("legacy dry-run: %v %#v", err, migration)
		}
		preview := migration.StructuredContent.(application.PlanMigrationResult)
		if !preview.Ready || !preview.DryRun || preview.ContentID == legacyArtifact.ContentID {
			t.Fatalf("migration preview failed parity: %#v", preview)
		}
	}
	for path, before := range map[string][]byte{legacyArtifact.Path: beforeLegacy, modernArtifact.Path: beforeModern} {
		after, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(before, after) {
			t.Fatalf("preview modified canonical source %q: %v", path, err)
		}
	}
	wrongSchema := v2ToolArgs(t, workspaceID, "update", "legacy-compatible", legacyArtifact.ContentID, tree)
	denied, err := runtime.Call(context.Background(), tools.CreatePlanToolName, wrongSchema)
	assertToolErrorContains(t, denied, err, "schema")
	stale := v2ToolArgs(t, workspaceID, "update", "modern-compatible", legacyArtifact.ContentID, tree)
	denied, err = runtime.Call(context.Background(), tools.CreatePlanToolName, stale)
	assertToolErrorContains(t, denied, err, "stale")
}
