package tools_test

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/tools"
)

func TestPlanMigrationToolRequiresExplicitReviewedPreview(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	schema, ok := runtime.Registry.Schema(tools.MigratePlanToolName)
	if !ok {
		t.Fatal("migrate_plan not registered")
	}
	var input map[string]any
	if err := json.Unmarshal(schema.InputSchema, &input); err != nil {
		t.Fatal(err)
	}
	if input["additionalProperties"] != false {
		t.Fatal("migration must reject unknown request fields")
	}
	properties := input["properties"].(map[string]any)
	for _, key := range []string{"expected_content_id", "preview_content_id", "acknowledge_migration", "dry_run"} {
		if _, exists := properties[key]; !exists {
			t.Fatalf("migration schema lacks %s", key)
		}
	}
	body, order := agentPlanFixture(false)
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "legacy-operation",
		"plan_content": body, "implementation_order": order,
	})
	if err != nil || createdResult.IsError {
		t.Fatalf("create fixture: %v %#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	original, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	args := map[string]any{"workspace_id": workspaceID, "name": "legacy-operation", "expected_content_id": created.ContentID}
	previewResult, err := runtime.Call(context.Background(), tools.MigratePlanToolName, args)
	if err != nil || previewResult.IsError {
		t.Fatalf("migration preview: %v %#v", err, previewResult)
	}
	preview := previewResult.StructuredContent.(application.PlanMigrationResult)
	if !preview.DryRun || !preview.Ready || preview.ContentID == created.ContentID {
		t.Fatalf("unexpected migration preview: %#v", preview)
	}
	unchanged, err := os.ReadFile(created.Path)
	if err != nil || string(unchanged) != string(original) {
		t.Fatalf("preview mutated source: %v", err)
	}
	args["dry_run"] = false
	denied, err := runtime.Call(context.Background(), tools.MigratePlanToolName, args)
	assertToolErrorContains(t, denied, err, "acknowledgement")
	args["acknowledge_migration"] = true
	args["preview_content_id"] = created.ContentID
	denied, err = runtime.Call(context.Background(), tools.MigratePlanToolName, args)
	assertToolErrorContains(t, denied, err, "preview")
	args["preview_content_id"] = preview.ContentID
	completed, err := runtime.Call(context.Background(), tools.MigratePlanToolName, args)
	if err != nil || completed.IsError {
		t.Fatalf("explicit migration: %v %#v", err, completed)
	}
	converted := completed.StructuredContent.(application.PlanMigrationResult)
	if converted.ContentID != preview.ContentID || !converted.Ready {
		t.Fatalf("migrated digest drift: %#v", converted)
	}
	data, err := os.ReadFile(created.Path)
	if err != nil || strings.Contains(string(data), "# Implementation order") {
		t.Fatalf("invalid migrated source: %v", err)
	}
	denied, err = runtime.Call(context.Background(), tools.MigratePlanToolName, args)
	assertToolErrorContains(t, denied, err, "stale")
}
