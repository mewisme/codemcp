package tools_test

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/projectcontext"
	"go.mewis.me/codemcp/internal/tools"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

func queuePlanArgs(t *testing.T, workspaceID, name string, policy plandoc.PlanScheduling) map[string]any {
	t.Helper()
	tree := v2ToolTree()
	tree.Scheduling = policy
	return v2ToolArgs(t, workspaceID, "create", name, "", tree)
}

func TestPlanQueueToolIsReadOnlyWithPriorityAndActiveBinding(t *testing.T) {
	runtime, workspaceID, workspaceRoot := newPlanAuthoringRuntime(t)
	schema, ok := runtime.Registry.Schema(tools.PreviewPlanQueueToolName)
	if !ok {
		t.Fatal("preview_plan_queue tool not registered")
	}
	var input map[string]any
	if err := json.Unmarshal(schema.InputSchema, &input); err != nil {
		t.Fatal(err)
	}
	if input["additionalProperties"] != false {
		t.Fatal("queue preview accepts untrusted fields")
	}
	for _, spec := range []struct {
		name   string
		policy plandoc.PlanScheduling
	}{
		{"critical-on-hold", plandoc.PlanScheduling{Priority: plandoc.PriorityP0, Availability: plandoc.AvailabilityOnHold, HoldReason: "Owner review pending"}},
		{"ready-important", plandoc.PlanScheduling{Priority: plandoc.PriorityP1, PriorityReason: "Explicit owner priority"}},
	} {
		result, err := runtime.Call(context.Background(), tools.CreatePlanToolName, queuePlanArgs(t, workspaceID, spec.name, spec.policy))
		if err != nil || result.IsError {
			t.Fatalf("create queue fixture %s: %v %#v", spec.name, err, result)
		}
	}
	v1Body, v1Order := agentPlanFixture(false)
	legacy, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "older-default",
		"plan_content": v1Body, "implementation_order": v1Order,
	})
	if err != nil || legacy.IsError {
		t.Fatalf("V1 fixture: %v %#v", err, legacy)
	}
	source := filepath.Join(workspacestate.New(workspaceRoot).PlansRoot(), "ready-important.md")
	before, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}
	result, err := runtime.Call(context.Background(), tools.PreviewPlanQueueToolName, map[string]any{"workspace_id": workspaceID})
	if err != nil || result.IsError {
		t.Fatalf("queue preview failed: %v %#v", err, result)
	}
	preview := result.StructuredContent.(projectcontext.PlanQueuePreview)
	if !preview.ScanComplete || !preview.AdmissionAllowed || preview.Recommended != "ready-important" ||
		len(preview.Candidates) != 3 || len(preview.ActiveBindings) != 0 {
		t.Fatalf("preview did not honor explicit priority: %#v", preview)
	}
	if preview.Candidates[0].Priority != plandoc.PriorityP1 || preview.Candidates[1].Priority != plandoc.PriorityP2 ||
		preview.Candidates[2].Priority != plandoc.PriorityP0 || preview.Candidates[2].Eligible {
		t.Fatalf("eligible-first priority ordering failed: %#v", preview.Candidates)
	}
	if preview.Candidates[1].PrioritySource != "default" {
		t.Fatalf("legacy p2 priority was implicitly promoted: %#v", preview.Candidates[1])
	}
	after, err := os.ReadFile(source)
	if err != nil || !reflect.DeepEqual(before, after) {
		t.Fatalf("preview mutated canonical source: %v", err)
	}
	owner := tools.WithMCPSessionID(context.Background(), "queue-owner-session")
	bindCheckpointSession(t, runtime, owner, workspaceID, "ready-important")
	bound, err := runtime.Call(owner, tools.PreviewPlanQueueToolName, map[string]any{"workspace_id": workspaceID, "focus_name": "older-default"})
	if err != nil || bound.IsError {
		t.Fatalf("leased queue inspection failed: %v %#v", err, bound)
	}
	held := bound.StructuredContent.(projectcontext.PlanQueuePreview)
	if held.AdmissionAllowed || held.Recommended != "" || len(held.ActiveBindings) != 1 ||
		held.ActiveBindings[0].PlanName != "ready-important" || held.ActiveBindings[0].PhaseID != "1A" ||
		held.Focus == nil || held.Focus.Name != "older-default" || held.Focus.Scheduling.Priority != plandoc.PriorityP2 {
		t.Fatalf("queue preview ignored active binding or V1 focus: %#v", held)
	}
	for _, candidate := range held.Candidates {
		if candidate.Name == "ready-important" && (!candidate.ActiveBinding || !containsQueueBlocker(candidate.Blockers, "active_binding")) {
			t.Fatalf("bound plan was recommended without lease: %#v", candidate)
		}
	}
	stable, err := runtime.Call(owner, tools.PreviewPlanQueueToolName, map[string]any{"workspace_id": workspaceID})
	if err != nil || stable.IsError || len(stable.StructuredContent.(projectcontext.PlanQueuePreview).ActiveBindings) != 1 {
		t.Fatalf("read-only preview changed trusted lease: %v %#v", err, stable)
	}
}

func containsQueueBlocker(values []string, target string) bool {
	for _, item := range values {
		if item == target {
			return true
		}
	}
	return false
}

func TestPlanQueueToolCannotAdmitIncompleteOrSpoofWorktree(t *testing.T) {
	runtime, workspaceID, workspaceRoot := newPlanAuthoringRuntime(t)
	for i := 0; i < projectcontext.MaxPlanQueueScanEntries+1; i++ {
		name := strings.Repeat("a", 8) + string(rune('a'+i/26)) + string(rune('a'+i%26))
		tree := v2ToolTree()
		tree.Name = name
		tree.Worktree = plandoc.MainWorktreeID
		doc, err := plandoc.NewV2CanonicalDocument(tree, "## Owner contract\n\nOnly owner authorization counts.")
		if err != nil {
			t.Fatal(err)
		}
		dest := filepath.Join(workspacestate.New(workspaceRoot).PlansRoot(), name+".md")
		if err := os.MkdirAll(filepath.Dir(dest), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(dest, doc.Render(), 0600); err != nil {
			t.Fatal(err)
		}
	}
	result, err := runtime.Call(context.Background(), tools.PreviewPlanQueueToolName, map[string]any{
		"workspace_id": workspaceID, "focus_name": "aaaaaaaa",
	})
	if err != nil || result.IsError {
		t.Fatalf("incomplete queue preview: %v %#v", err, result)
	}
	preview := result.StructuredContent.(projectcontext.PlanQueuePreview)
	if preview.ScanComplete || preview.AdmissionAllowed || preview.Recommended != "" {
		t.Fatalf("incomplete queue provided admission: %#v", preview)
	}
	extra, err := runtime.Call(context.Background(), tools.PreviewPlanQueueToolName, map[string]any{
		"workspace_id": workspaceID, "worktree_id": "main",
	})
	if err == nil && !extra.IsError {
		t.Fatal("untrusted explicit worktree input was accepted")
	}
}
