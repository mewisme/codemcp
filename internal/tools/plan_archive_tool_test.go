package tools

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"

	"go.mewis.me/codemcp/internal/approval"
	"go.mewis.me/codemcp/internal/controlguard"
	plandoc "go.mewis.me/codemcp/internal/plan"
)

type recordingPlanArchiveProvider struct {
	mu         sync.Mutex
	calls      int
	args       map[string]any
	worktreeID string
	err        error
}

func (*recordingPlanArchiveProvider) AuthorPlan(context.Context, map[string]any) (any, error) {
	return nil, errors.New("not implemented")
}

func (p *recordingPlanArchiveProvider) ArchivePlan(ctx context.Context, args map[string]any) (any, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.calls++
	p.args = cloneMap(args)
	p.worktreeID = plandoc.WorktreeIDFromContext(ctx)
	if p.err != nil {
		return nil, p.err
	}
	return map[string]any{
		"path": ".cm/plans/archive/abandoned.md", "name": args["name"],
		"worktree_id": p.worktreeID, "content_id": args["expected_content_id"],
		"archived": true, "dry_run": args["dry_run"] == true,
	}, nil
}

func (p *recordingPlanArchiveProvider) snapshot() (int, map[string]any, string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.calls, cloneMap(p.args), p.worktreeID
}

func planArchiveArgs(workspaceID string, dryRun bool) map[string]any {
	return map[string]any{
		"workspace_id":        workspaceID,
		"name":                "abandoned",
		"expected_content_id": "sha256:" + strings.Repeat("a", 64),
		"dry_run":             dryRun,
	}
}

func newPlanArchiveRuntime(t *testing.T) (*Runtime, string, *recordingPlanArchiveProvider) {
	t.Helper()
	runtime, workspaceID := newApprovalRuntime(t)
	provider := &recordingPlanArchiveProvider{}
	runtime.SetPlanAuthoringProvider(provider)
	RegisterPlanArchiveTool(runtime.Registry, runtime)
	return runtime, workspaceID, provider
}

func TestArchivePlanToolSchemaAndDryRun(t *testing.T) {
	runtime, workspaceID, provider := newPlanArchiveRuntime(t)
	schema, ok := runtime.Registry.Schema(ArchivePlanToolName)
	if !ok || schema.Approval == nil || !schema.Approval.Inline {
		t.Fatalf("archive_plan must be registered with inline approval: %#v", schema)
	}
	if schema.Annotations["destructiveHint"] != true {
		t.Fatalf("archive_plan must advertise destructive risk: %#v", schema.Annotations)
	}
	var input struct {
		Required             []string       `json:"required"`
		Properties           map[string]any `json:"properties"`
		AdditionalProperties bool           `json:"additionalProperties"`
	}
	if err := json.Unmarshal(schema.InputSchema, &input); err != nil {
		t.Fatal(err)
	}
	if input.AdditionalProperties {
		t.Fatal("archive_plan must reject unexpected input fields")
	}
	for _, name := range []string{"workspace_id", "name", "expected_content_id"} {
		found := false
		for _, required := range input.Required {
			found = found || required == name
		}
		if !found {
			t.Errorf("missing required argument %q", name)
		}
	}
	if _, ok := input.Properties["dry_run"]; !ok {
		t.Fatal("dry_run must be an available optional argument")
	}
	args := planArchiveArgs(workspaceID, true)
	result, err := runtime.Call(context.Background(), ArchivePlanToolName, args)
	if err != nil || result.IsError {
		t.Fatalf("dry run must not require approval: result=%#v err=%v", result, err)
	}
	if calls, passed, worktree := provider.snapshot(); calls != 1 || worktree != plandoc.MainWorktreeID || passed["expected_content_id"] != args["expected_content_id"] {
		t.Fatalf("dry run delegation calls=%d args=%#v worktree=%q", calls, passed, worktree)
	}
	for _, invalid := range []map[string]any{
		{"workspace_id": workspaceID, "name": "abandoned", "dry_run": true},
		{"workspace_id": workspaceID, "name": "../escape", "expected_content_id": args["expected_content_id"], "dry_run": true},
		{"workspace_id": workspaceID, "name": "abandoned", "expected_content_id": "stale", "dry_run": true},
		{"workspace_id": workspaceID, "name": "abandoned", "expected_content_id": args["expected_content_id"], "force": true},
	} {
		result, err := runtime.Call(context.Background(), ArchivePlanToolName, invalid)
		if err != nil || !result.IsError {
			t.Fatalf("invalid archive request passed: %#v err=%v", invalid, err)
		}
	}
	if calls, _, _ := provider.snapshot(); calls != 1 {
		t.Fatalf("invalid requests dispatched to provider %d times", calls-1)
	}
}

func TestArchivePlanToolRequiresDestructiveApproval(t *testing.T) {
	runtime, workspaceID, provider := newPlanArchiveRuntime(t)
	ctx := approvalContext("plan-archive-approval")
	args := planArchiveArgs(workspaceID, false)
	first, err := runtime.Call(ctx, ArchivePlanToolName, args)
	if err != nil || !first.IsError {
		t.Fatalf("unguarded archive unexpectedly succeeded: %#v err=%v", first, err)
	}
	challenge, ok := first.StructuredContent.(approvalRequiredResponse)
	if !ok || challenge.GuardCode != string(controlguard.CodeDestructiveMutation) || challenge.TargetTool != ArchivePlanToolName {
		t.Fatalf("archive did not issue destructive approval challenge: %#v", first.StructuredContent)
	}
	if calls, _, _ := provider.snapshot(); calls != 0 {
		t.Fatalf("archive reached provider before approval: %d", calls)
	}
	resultCh := make(chan approvalToolCallResult, 1)
	go func() {
		result, err := runtime.Call(ctx, ArchivePlanToolName, inlineApprovalArgs(args, challenge.ChallengeID, "Archive abandoned implementation plan"))
		resultCh <- approvalToolCallResult{result: result, err: err}
	}()
	request := waitForPendingApproval(t, runtime.Approvals)
	if request.TargetTool != ArchivePlanToolName {
		t.Fatalf("wrong approved target: %q", request.TargetTool)
	}
	if _, err := runtime.Approvals.Approve(request.ID, "reviewer", "approved"); err != nil {
		t.Fatal(err)
	}
	resolved := <-resultCh
	if resolved.err != nil || resolved.result.IsError {
		t.Fatalf("approved archive failed: %#v err=%v", resolved.result, resolved.err)
	}
	if calls, passed, worktree := provider.snapshot(); calls != 1 || worktree != plandoc.MainWorktreeID || passed[InlineApprovalArgumentKey] != nil {
		t.Fatalf("approved delegate calls=%d args=%#v worktree=%q", calls, passed, worktree)
	}
	stored, ok := runtime.Approvals.Get(request.ID)
	if !ok || stored.Status != approval.StatusConsumed {
		t.Fatalf("approval not consumed: %#v", stored)
	}
}

func TestArchivePlanToolDenialAndUnavailableProviderFailClosed(t *testing.T) {
	runtime, workspaceID, provider := newPlanArchiveRuntime(t)
	ctx := approvalContext("plan-archive-denial")
	args := planArchiveArgs(workspaceID, false)
	first, _ := runtime.Call(ctx, ArchivePlanToolName, args)
	challenge := first.StructuredContent.(approvalRequiredResponse)
	resultCh := make(chan approvalToolCallResult, 1)
	go func() {
		result, err := runtime.Call(ctx, ArchivePlanToolName, inlineApprovalArgs(args, challenge.ChallengeID, "Archive abandoned plan"))
		resultCh <- approvalToolCallResult{result: result, err: err}
	}()
	request := waitForPendingApproval(t, runtime.Approvals)
	if _, err := runtime.Approvals.Deny(request.ID, "reviewer", "denied"); err != nil {
		t.Fatal(err)
	}
	denied := <-resultCh
	if denied.err != nil || !denied.result.IsError {
		t.Fatalf("denied archive unexpectedly succeeded: %#v err=%v", denied.result, denied.err)
	}
	if calls, _, _ := provider.snapshot(); calls != 0 {
		t.Fatalf("denied archive delegated %d times", calls)
	}
	runtime.SetPlanAuthoringProvider(nil)
	unavailable, err := runtime.Call(context.Background(), ArchivePlanToolName, planArchiveArgs(workspaceID, true))
	if err != nil || !unavailable.IsError || !strings.Contains(unavailable.Content[0].Text, "unavailable") {
		t.Fatalf("absent provider must fail closed: %#v err=%v", unavailable, err)
	}
}

func TestArchivePlanToolBoundsProviderErrors(t *testing.T) {
	runtime, workspaceID, provider := newPlanArchiveRuntime(t)
	provider.err = errors.New(strings.Repeat("x", 3000))
	result, err := runtime.Call(context.Background(), ArchivePlanToolName, planArchiveArgs(workspaceID, true))
	if err != nil || !result.IsError || len([]rune(result.Content[0].Text)) > maxPlanAuthoringErrorRunes+50 {
		t.Fatalf("provider error must be bounded: %#v err=%v", result, err)
	}
}
