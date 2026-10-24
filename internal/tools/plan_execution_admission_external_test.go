package tools_test

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/tools"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

func TestWorktreeExecutionAdmissionBlocksParallelPlanWritersButNotReadOnlyTools(t *testing.T) {
	runtime, workspaceID, root := newPlanAuthoringRuntime(t)
	results := map[string]application.PlanAuthoringResult{}
	for _, name := range []string{"first-owner", "second-owner"} {
		result, err := runtime.Call(context.Background(), tools.CreatePlanToolName,
			v2ToolArgs(t, workspaceID, "create", name, "", v2ToolTree()))
		if err != nil || result.IsError {
			t.Fatalf("create %s: %v %#v", name, err, result)
		}
		results[name] = result.StructuredContent.(application.PlanAuthoringResult)
	}
	owner := planCompletionContext("exclusive-owner", "lease-owner")
	other := tools.WithMCPSessionID(context.Background(), "conflicting-owner")
	bindCheckpointSession(t, runtime, owner, workspaceID, "first-owner")
	leaseFile := filepath.Join(workspacestate.New(root).Root(), "plan-execution-leases", "main.lease")
	before, err := os.ReadFile(leaseFile)
	if err != nil || len(strings.TrimSpace(string(before))) != 64 {
		t.Fatalf("durable owner token not present: %v", err)
	}
	denied, err := runtime.Call(other, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "second-owner", "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	assertToolErrorContains(t, denied, err, "admission")
	second := results["second-owner"]
	conflicting, err := runtime.Call(other, tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "update", "second-owner", second.ContentID, v2ToolTree()))
	assertToolErrorContains(t, conflicting, err, "owned by another")
	checkpoint, err := runtime.Call(other, tools.UpdatePlanTasksToolName, taskCheckpointArgs(workspaceID, "first-owner", "1A", results["first-owner"].ContentID, "1A.1", "completed"))
	assertToolErrorContains(t, checkpoint, err, "owned by another")
	read, err := runtime.Call(other, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "second-owner",
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || read.IsError || read.StructuredContent.(tools.ProjectContextResult).Summary.Plans.Selected == nil {
		t.Fatalf("read-only context was incorrectly fenced: %v %#v", err, read)
	}
	preview, err := runtime.Call(other, tools.PreviewPlanQueueToolName, map[string]any{"workspace_id": workspaceID})
	if err != nil || preview.IsError {
		t.Fatalf("read-only queue blocked by lease: %v %#v", err, preview)
	}
	after, err := os.ReadFile(leaseFile)
	if err != nil || string(before) != string(after) {
		t.Fatalf("read-only tools changed lease epoch: %v", err)
	}
	terminal, err := runtime.Call(owner, tools.AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "partial", "title": "Release validated phase",
	})
	if err != nil || terminal.IsError {
		t.Fatalf("partial completion error: %v %#v", err, terminal)
	}
	if _, err := os.Stat(leaseFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("released lease file persisted: %v", err)
	}
	secondTry, err := runtime.Call(other, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "second-owner", "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || secondTry.IsError || secondTry.StructuredContent.(tools.ProjectContextResult).Summary.PlanExecution == nil {
		t.Fatalf("new owner could not bind after release: %v %#v", err, secondTry)
	}
}

func TestWorktreeAdmissionReadmissionUsesAuthenticatedCanonicalClosure(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	tree := v2ToolTree()
	tree.Execution.Mode = plandoc.ExecutionUntilTimeout
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", "durable-continuation", "", tree))
	if err != nil || createdResult.IsError {
		t.Fatalf("create %v %#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	ctx := tools.WithMCPSessionID(context.Background(), "recovery-proof-owner")
	bindCheckpointSession(t, runtime, ctx, workspaceID, "durable-continuation")
	tree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
	closedResult, err := runtime.Call(ctx, tools.CreatePlanToolName,
		v2ToolArgs(t, workspaceID, "update", "durable-continuation", created.ContentID, tree))
	if err != nil || closedResult.IsError {
		t.Fatalf("close initial phase %v %#v", err, closedResult)
	}
	closed := closedResult.StructuredContent.(application.PlanAuthoringResult)
	query := map[string]any{"workspace_id": workspaceID, "plan_name": "durable-continuation", "plan_execution": true, "continue_next_phase": true, "include_git": false, "include_memory": false, "include_skills": false}
	continued, err := runtime.Call(ctx, "project_context", query)
	if err != nil || continued.IsError {
		t.Fatalf("trusted continuation denied: %v %#v", err, continued)
	}
	summary := continued.StructuredContent.(tools.ProjectContextResult).Summary
	if summary.PlanExecution == nil || summary.PlanExecution.Phase.ID != "21" ||
		summary.PlanExecution.BaselineContentID != closed.ContentID || len(summary.PhaseClosureReceipt) != 71 {
		t.Fatalf("canonical receipt missing: %#v", summary)
	}
	delete(query, "continue_next_phase")
	replayed, err := runtime.Call(ctx, "project_context", query)
	if err != nil || replayed.IsError || replayed.StructuredContent.(tools.ProjectContextResult).Summary.PhaseClosureReceipt != "" {
		t.Fatalf("closure receipt was replayed: %v %#v", err, replayed)
	}
	other := tools.WithMCPSessionID(context.Background(), "different-session")
	stolen, err := runtime.Call(other, "project_context", query)
	assertToolErrorContains(t, stolen, err, "admission")
}

func TestWorktreeAdmissionRejectsHeldAndIncompleteExplicitTargets(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	for _, test := range []struct {
		name   string
		policy plandoc.PlanScheduling
	}{
		{"held-plan", plandoc.PlanScheduling{Priority: plandoc.PriorityP0, Availability: plandoc.AvailabilityOnHold, HoldReason: "Pending operator"}},
		{"dependent-plan", plandoc.PlanScheduling{DependsOn: []string{"unfinished-prerequisite"}}},
		{"unfinished-prerequisite", plandoc.PlanScheduling{}},
	} {
		tree := v2ToolTree()
		tree.Scheduling = test.policy
		if test.name == "dependent-plan" {
			continue
		}
		r, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", test.name, "", tree))
		if err != nil || r.IsError {
			t.Fatalf("create %s: %v %#v", test.name, err, r)
		}
	}
	tree := v2ToolTree()
	tree.Scheduling.DependsOn = []string{"unfinished-prerequisite"}
	add, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", "dependent-plan", "", tree))
	if err != nil || add.IsError {
		t.Fatalf("create dependent: %v %#v", err, add)
	}
	for _, name := range []string{"held-plan", "dependent-plan"} {
		query := map[string]any{"workspace_id": workspaceID, "plan_name": name, "plan_execution": true, "include_git": false, "include_memory": false, "include_skills": false}
		denied, err := runtime.Call(tools.WithMCPSessionID(context.Background(), "candidate-"+name), "project_context", query)
		assertToolErrorContains(t, denied, err, "denies phase admission")
	}
}

func TestWorktreeLeaseRecoveryToolDeniesImplicitAndUnapprovedRecovery(t *testing.T) {
	runtime, workspaceID, root := newPlanAuthoringRuntime(t)
	tree := v2ToolTree()
	created, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", "stale-protection", "", tree))
	if err != nil || created.IsError {
		t.Fatalf("create: %v %#v", err, created)
	}
	owner := tools.WithMCPSessionID(context.Background(), "original-runtime-owner")
	bindCheckpointSession(t, runtime, owner, workspaceID, "stale-protection")
	marker := filepath.Join(workspacestate.New(root).Root(), "plan-execution-leases", "main.lease")
	before, err := os.ReadFile(marker)
	if err != nil {
		t.Fatal(err)
	}
	recovery := tools.WithMCPSessionID(context.Background(), "untrusted-recoverer")
	args := map[string]any{"workspace_id": workspaceID, "rationale": "Previous runtime terminated and operator verified state"}
	denied, err := runtime.Call(recovery, tools.RecoverPlanExecutionLeaseToolName, args)
	if err == nil && !denied.IsError {
		t.Fatal("default-deny recovery unexpectedly succeeded")
	}
	runtime.PlanLeaseRecoveryAuthorization = func(context.Context, string, string) (string, error) { return "verified-operator", nil }
	denied, err = runtime.Call(recovery, tools.RecoverPlanExecutionLeaseToolName, args)
	if err == nil && !denied.IsError {
		t.Fatal("recovery succeeded without local destructive approval")
	}
	after, err := os.ReadFile(marker)
	if err != nil || string(before) != string(after) {
		t.Fatalf("unapproved recovery removed live epoch: %v", err)
	}
}

func TestWorktreeLeaseRecoveryWithApprovedOperatorAndPersistedMarker(t *testing.T) {
	runtime, workspaceID, root := newPlanAuthoringRuntime(t)
	markerDir := filepath.Join(workspacestate.New(root).Root(), "plan-execution-leases")
	if err := os.MkdirAll(markerDir, 0700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(markerDir, "main.lease")
	token := strings.Repeat("a", 64)
	if err := os.WriteFile(marker, []byte(token+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(markerDir, "main.owner.lock"), []byte(fmt.Sprintf("%x", sha256.Sum256([]byte(token)))), 0600); err != nil {
		t.Fatal(err)
	}
	ctx := tools.WithApprovalCorrelation(
		tools.WithCallSource(tools.WithMCPSessionID(context.Background(), "local-lease-operator"), "tunnel"),
		"local-lease-operator", "request-lease-recovery")
	args := map[string]any{"workspace_id": workspaceID, "rationale": "Verified old execution owner has terminated"}
	guarded, err := runtime.Call(ctx, tools.RecoverPlanExecutionLeaseToolName, args)
	if err != nil || !guarded.IsError {
		t.Fatalf("recovery did not demand approval: %v %#v", err, guarded)
	}
	payload, err := json.Marshal(guarded.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	var challenge struct {
		ChallengeID string `json:"challenge_id"`
	}
	if err := json.Unmarshal(payload, &challenge); err != nil || challenge.ChallengeID == "" {
		t.Fatalf("missing recovery approval challenge: %s %v", payload, err)
	}
	request, _, err := runtime.Approvals.CreateRequestWithTitle(challenge.ChallengeID, "local-lease-operator", workspaceID, "Recover stopped execution")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := runtime.Approvals.Approve(request.ID, "verified-local-operator", "runtime terminated"); err != nil {
		t.Fatal(err)
	}
	approved, err := runtime.Call(ctx, tools.RecoverPlanExecutionLeaseToolName, args)
	if err != nil || approved.IsError {
		t.Fatalf("approved recovery failed: %v %#v", err, approved)
	}
	result := approved.StructuredContent.(map[string]any)
	if result["recovered"] != true || result["actor"] != "verified-local-operator" {
		t.Fatalf("unattributed recovery: %#v", result)
	}
	if _, err := os.Lstat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("approved recovery left marker: %v", err)
	}
	journal, err := os.ReadFile(filepath.Join(markerDir, "recovery-audit.jsonl"))
	if err != nil || !strings.Contains(string(journal), "verified-local-operator") ||
		!strings.Contains(string(journal), request.ID) || !strings.Contains(string(journal), "lease_revoked") ||
		strings.Contains(string(journal), token) {
		t.Fatalf("missing or unsafe durable recovery audit: %v %s", err, journal)
	}
	if retry, err := runtime.Call(ctx, tools.RecoverPlanExecutionLeaseToolName, args); err == nil && !retry.IsError {
		t.Fatalf("used recovery approval was replayed: %#v", retry)
	}
}

func TestWorktreeLeaseRecoveryWithApprovedOperatorAndUnattributedMarker(t *testing.T) {
	runtime, workspaceID, root := newPlanAuthoringRuntime(t)
	created, err := runtime.Call(context.Background(), tools.CreatePlanToolName,
		v2ToolArgs(t, workspaceID, "create", "resume-after-legacy-recovery", "", v2ToolTree()))
	if err != nil || created.IsError {
		t.Fatalf("create plan before recovery: %v %#v", err, created)
	}
	markerDir := filepath.Join(workspacestate.New(root).Root(), "plan-execution-leases")
	if err := os.MkdirAll(markerDir, 0700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(markerDir, "main.lease")
	if err := os.WriteFile(marker, []byte(strings.Repeat("a", 64)+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	ctx := tools.WithApprovalCorrelation(
		tools.WithCallSource(tools.WithMCPSessionID(context.Background(), "unattributed-recovery-operator"), "tunnel"),
		"unattributed-recovery-operator", "request-unattributed-recovery")
	args := map[string]any{"workspace_id": workspaceID, "rationale": "Verified previous runtime process terminated"}
	guarded, err := runtime.Call(ctx, tools.RecoverPlanExecutionLeaseToolName, args)
	if err != nil || !guarded.IsError {
		t.Fatalf("legacy recovery did not require approval: %v %#v", err, guarded)
	}
	payload, err := json.Marshal(guarded.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	var challenge struct {
		ChallengeID string `json:"challenge_id"`
	}
	if err := json.Unmarshal(payload, &challenge); err != nil || challenge.ChallengeID == "" {
		t.Fatalf("missing challenge: %s %v", payload, err)
	}
	if _, err := os.Lstat(marker); err != nil {
		t.Fatalf("challenge alone revoked marker: %v", err)
	}
	request, _, err := runtime.Approvals.CreateRequestWithTitle(challenge.ChallengeID, "unattributed-recovery-operator", workspaceID, "Recover legacy owner")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := runtime.Approvals.Approve(request.ID, "verified-local-operator", "old runtime stopped"); err != nil {
		t.Fatal(err)
	}
	approved, err := runtime.Call(ctx, tools.RecoverPlanExecutionLeaseToolName, args)
	if err != nil || approved.IsError {
		t.Fatalf("approved unattributed recovery failed: %v %#v", err, approved)
	}
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("legacy marker not revoked after approval: %v", err)
	}
	journal, err := os.ReadFile(filepath.Join(markerDir, "recovery-audit.jsonl"))
	if err != nil || !strings.Contains(string(journal), `"provenance":"unattributed"`) ||
		!strings.Contains(string(journal), request.ID) || !strings.Contains(string(journal), "lease_revoked") {
		t.Fatalf("unattributed recovery audit missing: %v %s", err, journal)
	}
	bind, err := runtime.Call(ctx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "resume-after-legacy-recovery", "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || bind.IsError || bind.StructuredContent.(tools.ProjectContextResult).Summary.PlanExecution == nil {
		t.Fatalf("fresh phase admission failed after approved recovery: %v %#v", err, bind)
	}
}
