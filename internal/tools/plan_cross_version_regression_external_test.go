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

func TestCanonicalQueuePreviewAndSingleSchemaToolContract(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	if _, registered := runtime.Registry.Schema("migrate_plan"); registered {
		t.Fatal("manual conversion tool is still exposed")
	}
	tree := v2ToolTree()
	first, err := runtime.Call(context.Background(), tools.CreatePlanToolName,
		v2ToolArgs(t, workspaceID, "create", "lower-priority", "", tree))
	if err != nil || first.IsError {
		t.Fatalf("default canonical create: %v %#v", err, first)
	}
	firstArtifact := first.StructuredContent.(application.PlanAuthoringResult)
	tree.Scheduling.Priority = plandoc.PriorityP1
	second, err := runtime.Call(context.Background(), tools.CreatePlanToolName,
		v2ToolArgs(t, workspaceID, "create", "higher-priority", "", tree))
	if err != nil || second.IsError {
		t.Fatalf("priority canonical create: %v %#v", err, second)
	}
	secondArtifact := second.StructuredContent.(application.PlanAuthoringResult)
	original := make(map[string][]byte)
	for _, path := range []string{firstArtifact.Path, secondArtifact.Path} {
		original[path], err = os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 2; i++ {
		queue, err := runtime.Call(context.Background(), tools.PreviewPlanQueueToolName,
			map[string]any{"workspace_id": workspaceID})
		if err != nil || queue.IsError {
			t.Fatalf("read-only queue: %v %#v", err, queue)
		}
		result := queue.StructuredContent.(projectcontext.PlanQueuePreview)
		if !result.ScanComplete || !result.AdmissionAllowed ||
			result.Recommended != "higher-priority" || len(result.Candidates) != 2 {
			t.Fatalf("unexpected canonical priority: %#v", result)
		}
	}
	for path, before := range original {
		after, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(before, after) {
			t.Fatalf("read-only queue changed %s: %v", path, err)
		}
	}
	oldVersion := v2ToolArgs(t, workspaceID, "update", "lower-priority", firstArtifact.ContentID, tree)
	oldVersion["schema_version"] = float64(1)
	denied, err := runtime.Call(context.Background(), tools.CreatePlanToolName, oldVersion)
	if err == nil && !denied.IsError {
		t.Fatal("noncanonical schema version was accepted")
	}
	stale := v2ToolArgs(t, workspaceID, "update", "higher-priority", firstArtifact.ContentID, tree)
	denied, err = runtime.Call(context.Background(), tools.CreatePlanToolName, stale)
	assertToolErrorContains(t, denied, err, "stale")
}
