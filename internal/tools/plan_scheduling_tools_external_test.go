package tools_test

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/tools"
)

func TestPlanSchedulingToolUsesCASAndDoesNotWriteOnDryRun(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	tree := v2ToolTree()
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", "operator-plan", "", tree))
	if err != nil || createdResult.IsError {
		t.Fatalf("create: %v %#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	args := map[string]any{"workspace_id": workspaceID, "name": "operator-plan", "expected_content_id": created.ContentID, "dry_run": true,
		"patch": map[string]any{"priority": "p0", "priority_reason": "Owner reviewed urgency"}}
	preview, err := runtime.Call(context.Background(), tools.SetPlanSchedulingToolName, args)
	if err != nil || preview.IsError {
		t.Fatalf("dry-run patch: %v %#v", err, preview)
	}
	dry := preview.StructuredContent.(application.PlanSchedulingResult)
	if !dry.DryRun || dry.Updated.Priority != plandoc.PriorityP0 || dry.ContentID == created.ContentID {
		t.Fatalf("dry-run projection incorrect: %#v", dry)
	}
	args["dry_run"] = false
	updatedResult, err := runtime.Call(context.Background(), tools.SetPlanSchedulingToolName, args)
	if err != nil || updatedResult.IsError {
		t.Fatalf("scheduling update: %v %#v", err, updatedResult)
	}
	updated := updatedResult.StructuredContent.(application.PlanSchedulingResult)
	if updated.ContentID != dry.ContentID || updated.CompletedPhaseCount != created.CompletedPhaseCount {
		t.Fatalf("patch rewrote work progress: %#v", updated)
	}
	stale, err := runtime.Call(context.Background(), tools.SetPlanSchedulingToolName, args)
	assertToolErrorContains(t, stale, err, "stale")
	invalid := map[string]any{"workspace_id": workspaceID, "name": "operator-plan", "expected_content_id": updated.ContentID,
		"patch": map[string]any{"priority": "p3", "unknown_write_field": true}}
	rejected, err := runtime.Call(context.Background(), tools.SetPlanSchedulingToolName, invalid)
	assertToolErrorContains(t, rejected, err, "invalid scheduling patch")
}

func TestQueueOverrideRequiresTrustedOperatorAndCannotBypassEligibility(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	var contents = map[string]string{}
	for _, spec := range []struct {
		name     string
		priority plandoc.PlanPriority
		depends  []string
	}{
		{"top-ranked", plandoc.PriorityP0, nil},
		{"manual-choice", plandoc.PriorityP2, nil},
		{"blocked-choice", plandoc.PriorityP1, []string{"top-ranked"}},
	} {
		tree := v2ToolTree()
		tree.Scheduling = plandoc.PlanScheduling{Priority: spec.priority, DependsOn: spec.depends}
		result, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", spec.name, "", tree))
		if err != nil || result.IsError {
			t.Fatalf("create queue fixture %s: %v %#v", spec.name, err, result)
		}
		contents[spec.name] = result.StructuredContent.(application.PlanAuthoringResult).ContentID
	}
	ctx := tools.WithMCPSessionID(context.Background(), "trusted-operator-session")
	args := map[string]any{"workspace_id": workspaceID, "name": "manual-choice", "expected_content_id": contents["manual-choice"],
		"rationale":  "Maintenance window selected by authorized owner",
		"expires_at": time.Now().Add(20 * time.Minute).UTC().Format(time.RFC3339)}
	noAuth, err := runtime.Call(ctx, tools.AuthorizePlanQueueOverrideToolName, args)
	assertToolErrorContains(t, noAuth, err, "operator authorization")
	runtime.PlanOverrideAuthorization = func(ctx context.Context, workspaceID, worktreeID, name string) (string, error) {
		if name != "manual-choice" || workspaceID == "" || worktreeID != plandoc.MainWorktreeID {
			return "", errors.New("invalid trusted override scope")
		}
		return "operator:verified-owner", nil
	}
	untrusted, err := runtime.Call(context.Background(), tools.AuthorizePlanQueueOverrideToolName, args)
	assertToolErrorContains(t, untrusted, err, "trusted session")
	success, err := runtime.Call(ctx, tools.AuthorizePlanQueueOverrideToolName, args)
	if err != nil || success.IsError {
		t.Fatalf("authorized override: %v %#v", err, success)
	}
	receipt := success.StructuredContent.(tools.PlanQueueOverrideReceipt)
	if receipt.AdmissionGranted || receipt.Name != "manual-choice" || receipt.Actor != "operator:verified-owner" ||
		receipt.TargetContentID != contents["manual-choice"] || receipt.WorktreeID != plandoc.MainWorktreeID ||
		receipt.ID == "" || receipt.QueueFingerprint == "" || receipt.ExpiresAt.Before(time.Now()) {
		t.Fatalf("override forged admission or lost audit fields: %#v", receipt)
	}
	sub, snapshot := runtime.InstructionChanges.Subscribe(64)
	defer runtime.InstructionChanges.Unsubscribe(sub)
	found := false
	for _, event := range snapshot.Events {
		if event.Operation == "queue_override_authorized" && event.Name == "manual-choice" {
			if event.Actor != receipt.Actor || event.Rationale != receipt.Rationale ||
				event.TargetContentID != receipt.TargetContentID || event.ExpiresAt == "" {
				t.Fatalf("audit details missing: %#v", event)
			}
			found = true
		}
	}
	if !found {
		t.Fatal("operator decision did not reach existing instruction change stream")
	}
	for _, bad := range []struct{ name, id string }{
		{"top-ranked", contents["top-ranked"]},
		{"blocked-choice", contents["blocked-choice"]},
		{"manual-choice", "sha256:" + strings.Repeat("a", 64)},
	} {
		args["name"], args["expected_content_id"] = bad.name, bad.id
		r, err := runtime.Call(ctx, tools.AuthorizePlanQueueOverrideToolName, args)
		if err == nil && !r.IsError {
			t.Fatalf("unsafe override accepted: %s", bad.name)
		}
	}
	args["name"], args["expected_content_id"] = "manual-choice", contents["manual-choice"]
	args["expires_at"] = time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)
	expired, err := runtime.Call(ctx, tools.AuthorizePlanQueueOverrideToolName, args)
	assertToolErrorContains(t, expired, err, "expiration")
	args["expires_at"] = time.Now().Add(2 * time.Hour).UTC().Format(time.RFC3339)
	excessive, err := runtime.Call(ctx, tools.AuthorizePlanQueueOverrideToolName, args)
	assertToolErrorContains(t, excessive, err, "expiration")
}

func TestOverrideDoesNotBypassExistingExecutionLease(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	for _, name := range []string{"first-choice", "second-choice"} {
		tree := v2ToolTree()
		priority := plandoc.PriorityP1
		if name == "first-choice" {
			priority = plandoc.PriorityP0
		}
		tree.Scheduling.Priority = priority
		r, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", name, "", tree))
		if err != nil || r.IsError {
			t.Fatalf("create: %v %#v", err, r)
		}
	}
	runtime.PlanOverrideAuthorization = func(context.Context, string, string, string) (string, error) { return "authorized-owner", nil }
	owner := tools.WithMCPSessionID(context.Background(), "existing-lease")
	bindCheckpointSession(t, runtime, owner, workspaceID, "first-choice")
	result, err := runtime.Call(owner, "project_context", map[string]any{"workspace_id": workspaceID, "plan_name": "second-choice", "include_memory": false, "include_skills": false, "include_git": false})
	if err != nil || result.IsError {
		t.Fatal(err)
	}
	content := result.StructuredContent.(tools.ProjectContextResult).Summary.Plans.Selected.ContentID
	args := map[string]any{"workspace_id": workspaceID, "name": "second-choice", "expected_content_id": content,
		"rationale":  "Manual maintenance scheduling approval",
		"expires_at": time.Now().Add(20 * time.Minute).UTC().Format(time.RFC3339)}
	denied, err := runtime.Call(owner, tools.AuthorizePlanQueueOverrideToolName, args)
	assertToolErrorContains(t, denied, err, "active lease")
}
