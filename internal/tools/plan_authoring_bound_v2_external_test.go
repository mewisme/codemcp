package tools_test

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/tools"
)

func TestBoundV2AuthoringRejectsOutOfPhaseTaskAndAcceptanceChanges(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	const name = "guarded-state"
	tree := v2ToolTree()
	tree.Phases[1].Acceptance = []plandoc.TreeAcceptance{{ID: "A1", Title: "Future review", Status: plandoc.TaskPending}}
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", name, "", tree))
	if err != nil || createdResult.IsError {
		t.Fatalf("create: %v %#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	original, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	ctx := tools.WithMCPSessionID(context.Background(), "out-of-phase-writer")
	bindCheckpointSession(t, runtime, ctx, workspaceID, name)
	cases := []struct {
		name      string
		mutate    func(*plandoc.PlanTree)
		rejection string
	}{
		{"future status", func(next *plandoc.PlanTree) { next.Phases[1].Tasks[0].Status = plandoc.TaskInProgress }, "only bound phase"},
		{"future evidence", func(next *plandoc.PlanTree) { next.Phases[1].Tasks[0].Evidence = "forged future proof" }, "only bound phase"},
		{"future task identity", func(next *plandoc.PlanTree) { next.Phases[1].Tasks[0].ID = "21.2" }, "only bound phase"},
		{"future phase gate", func(next *plandoc.PlanTree) { next.Phases[1].Acceptance[0].Status = plandoc.TaskInProgress }, "only bound phase"},
		{"terminal status", func(next *plandoc.PlanTree) { next.Acceptance[0].Status = plandoc.TaskInProgress }, "terminal acceptance"},
		{"terminal identity", func(next *plandoc.PlanTree) { next.Acceptance[0].ID = "A2" }, "terminal acceptance"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			changed := v2ToolTree()
			changed.Phases[1].Acceptance = append([]plandoc.TreeAcceptance(nil), tree.Phases[1].Acceptance...)
			tc.mutate(&changed)
			rejected, err := runtime.Call(ctx, tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "update", name, created.ContentID, changed))
			assertToolErrorContains(t, rejected, err, tc.rejection)
			persisted, err := os.ReadFile(created.Path)
			if err != nil || string(persisted) != string(original) {
				t.Fatalf("rejected update modified persisted plan: %v", err)
			}
		})
	}
	tree.Phases[0].Tasks[0].Status = plandoc.TaskInProgress
	permitted, err := runtime.Call(ctx, tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "update", name, created.ContentID, tree))
	if err != nil || permitted.IsError {
		t.Fatalf("bound phase task update rejected: %v %#v", err, permitted)
	}
}

func TestBoundV2AuthoringCommitUsesPersistedNormalizedRevision(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	const name = "legacy-normalization"
	tree := v2ToolTree()
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", name, "", tree))
	if err != nil || createdResult.IsError {
		t.Fatalf("create: %v %#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	legacy := `---
schema_version: 2
name: legacy-normalization
title: Transport reliability
overview: Protect client owners and update safety.
worktree: main
phases:
  - id: "1A"
    title: Owner validation
    tasks:
      - id: "1A.1"
        title: Check owner
        status: pending
  - id: "21"
    title: Safe recovery
    overview: Keep legacy safety evidence.
    tasks:
      - id: "21.1"
        title: Reject stale writers
        status: pending
acceptance:
  - id: A1
    title: Final proof
    status: pending
---

## Contract

Protect client owners and update safety.
`
	if err := os.WriteFile(created.Path, []byte(legacy), 0600); err != nil {
		t.Fatal(err)
	}
	previous, err := plandoc.ParseVersioned([]byte(legacy))
	if err != nil {
		t.Fatalf("legacy V2 parse: %v", err)
	}
	tree, ok := previous.V2Tree()
	if !ok {
		t.Fatal("legacy V2 tree unavailable")
	}
	ctx := tools.WithMCPSessionID(context.Background(), "normalization-writer")
	bindCheckpointSession(t, runtime, ctx, workspaceID, name)
	tree.Phases[0].Tasks[0].Status = plandoc.TaskInProgress
	result, err := runtime.Call(ctx, tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "update", name, previous.ContentID(), tree))
	if err != nil || result.IsError {
		t.Fatalf("normalized bound update: %v %#v", err, result)
	}
	updated := result.StructuredContent.(application.PlanAuthoringResult)
	persisted, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	document, err := plandoc.ParseVersioned(persisted)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(persisted), "Keep legacy safety evidence.") || updated.ContentID != document.ContentID() {
		t.Fatalf("legacy context or canonical content ID lost: result=%s persisted=%s", updated.ContentID, document.ContentID())
	}
	tree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
	continuation, err := runtime.Call(ctx, tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "update", name, updated.ContentID, tree))
	if err != nil || continuation.IsError {
		t.Fatalf("binding did not adopt persisted revision: %v %#v", err, continuation)
	}
}

func TestCreatePlanAcceptsJSONNumberSchemaVersionEndToEnd(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	const name = "integer-schema"
	tree := v2ToolTree()
	args := v2ToolArgs(t, workspaceID, "create", name, "", tree)
	args["schema_version"] = json.Number("2")
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, args)
	if err != nil || createdResult.IsError {
		t.Fatalf("V2 json.Number create: %v %#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	args = v2ToolArgs(t, workspaceID, "update", name, created.ContentID, tree)
	args["schema_version"] = json.Number("2")
	updatedResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, args)
	if err != nil || updatedResult.IsError {
		t.Fatalf("V2 json.Number update: %v %#v", err, updatedResult)
	}
	updated := updatedResult.StructuredContent.(application.PlanAuthoringResult)
	if updated.ContentID != created.ContentID {
		t.Fatalf("unchanged V2 json.Number update changed revision: %s vs %s", created.ContentID, updated.ContentID)
	}
}
