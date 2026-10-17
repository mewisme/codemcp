package app

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/approval"
	"go.mewis.me/codemcp/internal/controlguard"
	"go.mewis.me/codemcp/internal/history/completion"
	"go.mewis.me/codemcp/internal/runtime/activity"
	"go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/runtime/statussync"
	"go.mewis.me/codemcp/internal/tools"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestStatusHubOwnerEventsAdvanceAfterCommittedCompletionAndExecution(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	ws, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	completions, err := completion.NewWorkspaceService(manager, completion.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer completions.Close()
	executions := shell.NewExecutionHub()
	defer executions.Close()
	a := &App{Activity: activity.NewStream(), Tools: &tools.Runtime{
		Workspaces: manager, Completions: completions, Executions: executions,
	}}
	if _, err := a.componentStatusCandidates("run_owner_events"); err != nil {
		t.Fatalf("passive owner snapshot: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hub, stop, err := a.AttachStatusHub(ctx, "run_owner_events")
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	scope, err := statussync.NewScope(statussync.Grant{
		SubjectKind: statussync.SubjectRuntimeOperator, PrincipalID: "operator",
		RunID: "run_owner_events", AllTargets: true, IncludeGlobal: true,
		WorkspaceIDs: []string{ws.ID},
	})
	if err != nil {
		t.Fatal(err)
	}
	query := func(target statussync.TargetID, since string) statussync.HubQuery {
		return statussync.HubQuery{Scope: scope, RunID: "run_owner_events", Targets: []statussync.TargetID{target},
			Since: since, Wait: time.Second * 2}
	}
	first, err := hub.Query(ctx, query("service:completion-manager", ""))
	if err != nil || len(first.Targets) != 1 {
		t.Fatalf("completion baseline %+v: %v", first, err)
	}
	_, created, err := completions.Accept(completion.Identity{AgentID: "0123456789abcdef", Source: "test"},
		completion.Input{WorkspaceID: ws.ID, Title: "Completed", Status: completion.StatusCompleted})
	if err != nil || !created {
		t.Fatalf("completion event: %v", err)
	}
	changed, err := hub.Query(ctx, query("service:completion-manager", first.Cursor))
	if err != nil || !changed.Changed || changed.Revision <= first.Revision || len(changed.Targets) != 1 ||
		changed.Targets[0].Details["event_sequence"] == 0 {
		t.Fatalf("committed completion did not wake status: %+v %v", changed, err)
	}
	encoded, _ := json.Marshal(changed)
	if strings.Contains(string(encoded), "Completed") || strings.Contains(string(encoded), ws.Path) {
		t.Fatalf("status projected sensitive completion details: %s", encoded)
	}
	base, err := hub.Query(ctx, query("service:execution-hub", ""))
	if err != nil || len(base.Targets) != 1 {
		t.Fatalf("execution baseline %+v %v", base, err)
	}
	run, err := executions.Begin(shell.ExecutionInput{WorkspaceID: ws.ID, Command: "private command", Tool: "run_command"})
	if err != nil {
		t.Fatal(err)
	}
	active, err := hub.Query(ctx, query("service:execution-hub", base.Cursor))
	if err != nil || !active.Changed || active.Targets[0].Details["active_count"] != 1 {
		t.Fatalf("committed execution start not observed %+v %v", active, err)
	}
	if err := run.Finish(shell.ExecutionStatusSuccess, nil, false); err != nil {
		t.Fatal(err)
	}
	terminal, err := hub.Query(ctx, query("service:execution-hub", active.Cursor))
	if err != nil || !terminal.Changed || terminal.Targets[0].Details["active_count"] != 0 {
		t.Fatalf("terminal execution not observed %+v %v", terminal, err)
	}
	stop()
	if _, err := hub.Query(context.Background(), query("service:completion-manager", "")); err == nil {
		t.Fatal("closed hub still serving old run")
	}
}

func TestStatusHubApprovalPostCommitEventsWakePendingCountWithoutPayload(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := approval.NewManager("instance-owner-status")
	a := &App{Activity: activity.NewStream(), Tools: &tools.Runtime{Approvals: manager}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hub, stop, err := a.AttachStatusHub(ctx, "run_approval_owner")
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	scope, err := statussync.NewScope(statussync.Grant{
		SubjectKind: statussync.SubjectRuntimeOperator, PrincipalID: "operator",
		RunID: "run_approval_owner", AllTargets: true, IncludeGlobal: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	query := func(cursor string) statussync.HubQuery {
		return statussync.HubQuery{Scope: scope, RunID: "run_approval_owner",
			Targets: []statussync.TargetID{"service:approval-manager"}, Since: cursor, Wait: 2 * time.Second}
	}
	initial, err := hub.Query(ctx, query(""))
	if err != nil || initial.Targets[0].Details["pending_count"] != 0 {
		t.Fatalf("baseline %+v %v", initial, err)
	}
	challenge, _, err := manager.CreateChallenge(approval.ChallengeInput{
		CallerID: "caller", RequestCorrelationID: "request", SessionHash: "hash",
		WorkspaceID: "ws_private", Source: "desktop", TargetTool: "run_command",
		Arguments: map[string]any{"command": "PRIVATE_PASSWORD=secret"},
		GuardCode: controlguard.CodeControlPlaneMutation, GuardReason: "guarded", Title: "Sensitive approval",
	})
	if err != nil {
		t.Fatal(err)
	}
	request, _, err := manager.CreateRequestWithCorrelation(challenge.ID, "caller", "ws_private", "Sensitive approval")
	if err != nil {
		t.Fatal(err)
	}
	pending, err := hub.Query(ctx, query(initial.Cursor))
	if err != nil || !pending.Changed || pending.Targets[0].Details["pending_count"] != 1 {
		t.Fatalf("pending request not committed %+v %v", pending, err)
	}
	if _, err := manager.Deny(request.ID, "operator", "denied"); err != nil {
		t.Fatal(err)
	}
	final, err := hub.Query(ctx, query(pending.Cursor))
	if err != nil || !final.Changed || final.Targets[0].Details["pending_count"] != 0 {
		t.Fatalf("terminal request not reflected %+v %v", final, err)
	}
	body, _ := json.Marshal(final)
	if strings.Contains(string(body), "PRIVATE_PASSWORD") || strings.Contains(string(body), "Sensitive approval") {
		t.Fatal("approval payload leaked into status")
	}
}
