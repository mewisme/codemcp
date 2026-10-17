package app

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/approval"
	"go.mewis.me/codemcp/internal/config"
	mcpoauth "go.mewis.me/codemcp/internal/oauth"
	"go.mewis.me/codemcp/internal/runtime/activity"
	"go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/runtime/statussync"
	"go.mewis.me/codemcp/internal/tools"
	"go.mewis.me/codemcp/internal/tunnel"
	"go.mewis.me/codemcp/internal/upstream"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestComponentStatusProjectsRealOwnersWithoutConnecting(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	client := &restartUpstreamClient{}
	manager := upstream.NewManagerWithClient(nil, client)
	if err := manager.Add(upstream.Server{ID: "alpha:beta", Enabled: true, Transport: "stdio", Command: "echo"}); err != nil {
		t.Fatal(err)
	}
	if err := manager.Add(upstream.Server{ID: "disabled", Transport: "stdio", Command: "echo"}); err != nil {
		t.Fatal(err)
	}
	ws := workspace.NewManager(t.TempDir() + "/workspaces.json")
	path := t.TempDir()
	item, err := ws.Register(path)
	if err != nil {
		t.Fatal(err)
	}
	shellRoot := t.TempDir()
	oauthPath := t.TempDir() + "/oauth.json"
	a := &App{Config: config.NewRuntimeStore(config.Default()), Tunnel: tunnel.NewConfigured(tunnel.Config{}, nil), Upstream: manager, OAuth: mcpoauth.NewStore(oauthPath), Tools: &tools.Runtime{Workspaces: ws, Shell: shell.NewManager(ws, shellRoot)}}
	a.transitionLifecycle(lifecycleReady, nil) // no active generation ctx: never claim runtime ready
	scope, err := statussync.NewScope(statussync.Grant{SubjectKind: statussync.SubjectRuntimeOperator, PrincipalID: "local_operator", RunID: "run_a", AllTargets: true, IncludeGlobal: true, WorkspaceIDs: []string{item.ID}})
	if err != nil {
		t.Fatal(err)
	}
	result, err := a.ReadComponentStatuses(scope, "run_a", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	seen := make(map[statussync.TargetID]statussync.Target, len(result))
	for _, target := range result {
		if err := target.Validate(); err != nil {
			t.Fatalf("invalid projected %s: %v", target.ID, err)
		}
		seen[target.ID] = target
	}
	if seen["runtime"].Ready || seen["upstream:alpha:beta"].Ready || seen["desktop:native-webviews"].Ready {
		t.Fatal("read claimed runtime, upstream or native WebView readiness without owner evidence")
	}
	if seen["upstream:disabled"].Health != statussync.HealthDisabled {
		t.Fatal("disabled upstream projected as active")
	}
	for _, id := range []statussync.TargetID{
		"service:configuration", "service:oauth", "service:shell-sessions", "service:workspace-containers",
	} {
		item := seen[id]
		if item.Phase != statussync.PhaseRunning || item.Ready || item.Health == statussync.HealthHealthy {
			t.Fatalf("manager registration incorrectly reported readiness for %s: %+v", id, item)
		}
	}
	if seen["service:mcp-http"].Ready || seen["service:mcp-http"].Health == statussync.HealthHealthy {
		t.Fatal("MCP HTTP socket readiness inferred from configuration")
	}
	if _, err := os.Stat(oauthPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("passive status read touched OAuth state: %v", err)
	}
	if _, ok := seen[statussync.TargetID("workspace:"+item.ID)]; !ok {
		t.Fatal("workspace status missing")
	}
	if len(client.connected) != 0 || len(client.refreshed) != 0 || len(client.closed) != 0 {
		t.Fatal("status read started, probed or restarted upstream client")
	}
	encoded, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), path) || strings.Contains(string(encoded), "private_token") {
		t.Fatal("status response leaked a raw owner field")
	}
	// Neither an old run nor a guessed workspace can reuse the operator grant.
	if _, err := a.ReadComponentStatuses(scope, "run_old", "", nil); err == nil {
		t.Fatal("cross-run status read accepted")
	}
	if _, err := a.ReadComponentStatuses(scope, "run_a", "another_workspace", nil); !errors.Is(err, statussync.ErrNotFound) {
		t.Fatalf("unauthorized workspace disclosed: %v", err)
	}
	if _, err := a.ReadComponentStatuses(scope, "run_a", "", []statussync.TargetID{"agent:not_visible"}); !errors.Is(err, statussync.ErrNotFound) {
		t.Fatalf("absent/forbidden target disclosed: %v", err)
	}
}

func TestComponentStatusPureProjectorNeverForwardsSensitiveOwnerRecords(t *testing.T) {
	secret := "SUPER_PRIVATE_RESULT_4v11"
	at := time.Now().UTC()
	projectors := []struct {
		name string
		run  func() (statussync.BoundTarget, error)
	}{
		{"agent", func() (statussync.BoundTarget, error) {
			return ProjectAgentStatus("run_a", agent.Snapshot{ID: "agent_a", WorkspaceID: "ws_a", State: "completed", Revision: 8, AttemptGeneration: 3, Title: secret, Result: secret, Error: secret}, at)
		}},
		{"approval", func() (statussync.BoundTarget, error) {
			return ProjectApprovalStatus("run_a", approval.Request{ID: "request_a", WorkspaceID: "ws_a", Status: "pending", Title: secret, Command: secret, Arguments: json.RawMessage(`{"password":"SUPER_PRIVATE_RESULT_4v11"}`)}, at)
		}},
		{"execution", func() (statussync.BoundTarget, error) {
			return ProjectExecutionStatus("run_a", shell.ExecutionInfo{ID: "exec_a", WorkspaceID: "ws_a", Command: secret, CWD: secret, Status: "running"}, at)
		}},
		{"process", func() (statussync.BoundTarget, error) {
			return ProjectProcessStatus("run_a", "ws_a", shell.ProcessInfo{ID: "proc_a", Command: secret, CWD: secret, Running: true}, at)
		}},
	}
	for _, tt := range projectors {
		t.Run(tt.name, func(t *testing.T) {
			bound, err := tt.run()
			if err != nil {
				t.Fatal(err)
			}
			if bound.WorkspaceID != "ws_a" || bound.RunID != "run_a" {
				t.Fatal("source scope discarded")
			}
			if err := bound.Target.Validate(); err != nil {
				t.Fatal(err)
			}
			bytes, err := json.Marshal(bound.Target)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(bytes), secret) || strings.Contains(string(bytes), "command") || strings.Contains(string(bytes), "result") {
				t.Fatalf("sensitive owner data in %s status: %s", tt.name, bytes)
			}
		})
	}
	if _, err := ProjectAgentStatus("run_a", agent.Snapshot{ID: "../secret", WorkspaceID: "ws_a"}, at); err == nil {
		t.Fatal("invalid agent ID accepted")
	}
}

func TestComponentStatusNeverInventsActionAuthorityOrReadiness(t *testing.T) {
	at := time.Now().UTC()
	enabled := true
	desc := ComponentDescriptor{ID: "service:tunnel", Kind: statussync.KindService, Owner: "tunnel.Client", State: ComponentSupported, Enabled: &enabled,
		Actions: []ComponentAction{{Name: statussync.ActionRestart, Supported: true}}}
	status, err := componentStatus(desc, ownerObservation{known: true, running: true, ready: true}, at)
	if err != nil {
		t.Fatal(err)
	}
	if !status.Ready || len(status.Actions) != 1 || !status.Actions[0].Supported || status.Actions[0].Allowed {
		t.Fatalf("status authority incorrect: %+v", status)
	}
	*desc.Enabled = false
	if !*status.Enabled {
		t.Fatal("projected enabled pointer aliased mutable config")
	}
	status, err = componentStatus(desc, ownerObservation{known: true, running: true, ready: true}, at)
	if err != nil || status.Ready || status.Health != statussync.HealthDisabled {
		t.Fatalf("disabled owner reported ready: %+v %v", status, err)
	}
	desc.State = ComponentUnsupported
	status, err = componentStatus(desc, ownerObservation{ready: true, running: true, known: true}, at)
	if err != nil || status.Health != statussync.HealthUnsupported || status.Ready {
		t.Fatalf("unsupported owner reported ready: %+v %v", status, err)
	}
	desc.State = ComponentSupported
	desc.Enabled = &enabled
	if _, err := componentStatus(desc, ownerObservation{details: map[string]int64{"raw_password": 1}}, at); err == nil {
		t.Fatal("unsafe owner counter leaked")
	}
	if _, err := componentStatus(desc, ownerObservation{details: map[string]int64{"active_count": -1}}, at); err == nil {
		t.Fatal("negative count accepted")
	}
}

func TestComponentActivityInvalidationsAreOnlyCommittedSafeIDs(t *testing.T) {
	events := []activity.Event{
		{Kind: "tunnel.ready", Source: "tunnel", Message: "api_key=secret", Raw: map[string]any{"token": "secret"}},
		{Kind: "runtime.lifecycle", Source: "runtime", Message: "secret"},
		{Kind: "runtime.config", Source: "runtime", Message: "secret"},
		{Kind: "runtime.service", Source: "runtime", Tool: "upstream:alpha:beta", Message: "secret"},
		{Kind: "runtime.service", Source: "runtime", Tool: "../private"},
		{Kind: "tool_call", Source: "unknown", WorkspaceID: "ws_private", Message: "secret"},
	}
	want := [][]statussync.TargetID{{"service:tunnel"}, {"runtime"}, {"runtime"}, {"upstream:alpha:beta"}, nil, nil}
	for i, event := range events {
		got := ComponentInvalidationFromActivity(event)
		if !reflect.DeepEqual(got, want[i]) {
			t.Fatalf("invalidation %d = %#v want %#v", i, got, want[i])
		}
		bytes, err := json.Marshal(got)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(bytes), "secret") || strings.Contains(string(bytes), "ws_private") {
			t.Fatal("raw activity payload leaked")
		}
		if refresh := ComponentInvalidationForActivity(event).RefreshCatalog; refresh != (i == 1 || i == 2) {
			t.Fatalf("invalid catalog refresh policy for event %d: %v", i, refresh)
		}
	}
}

func TestRuntimeLifecycleInvalidationIsPublishedAfterCommittedGeneration(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	a := &App{Activity: activity.NewStream()}
	channel := a.Activity.Subscribe()
	defer a.Activity.Unsubscribe(channel)
	ctx := context.Background()
	generation := a.transitionLifecycle(lifecycleReady, ctx)
	select {
	case event := <-channel:
		if event.Source != "runtime" || event.Kind != "runtime.lifecycle" || event.Message != "" || event.Raw != nil {
			t.Fatalf("unexpected private lifecycle event: %+v", event)
		}
		phase, committed, active := a.lifecycleSnapshot()
		if phase != lifecycleReady || committed != generation || active != ctx {
			t.Fatalf("invalidation preceded owner commit: %v %d %v", phase, committed, active)
		}
		if !reflect.DeepEqual(ComponentInvalidationFromActivity(event), []statussync.TargetID{"runtime"}) {
			t.Fatal("committed lifecycle invalidation lost canonical target ID")
		}
	default:
		t.Fatal("committed lifecycle did not notify existing activity subscribers")
	}
}

func TestNativeAdvertisementRequiresOwnerEvidenceAndRunBoundScope(t *testing.T) {
	at := time.Now().UTC()
	if _, err := ProjectNativeWebViewStatus(NativeWebViewObservation{RunID: "run_a", Ready: true}, at); err == nil {
		t.Fatal("native ready with no active native owner")
	}
	item, err := ProjectNativeWebViewStatus(NativeWebViewObservation{RunID: "run_a", Running: true, Ready: true, Generation: 8}, at)
	if err != nil || !item.Target.Ready || item.Target.Generation != 8 {
		t.Fatalf("native observation failed: %+v %v", item, err)
	}
	scope, err := statussync.NewScope(statussync.Grant{SubjectKind: statussync.SubjectDesktopOperator, PrincipalID: "verified_desktop", RunID: "run_a", AllTargets: true, IncludeGlobal: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := scope.Select("run_old", "", nil, []statussync.BoundTarget{item}); err == nil {
		t.Fatal("previous runtime accepted native advertisement")
	}
	if got, err := scope.Select("run_a", "", nil, []statussync.BoundTarget{item}); err != nil || len(got) != 1 {
		t.Fatalf("valid native ad rejected: %+v %v", got, err)
	}
}

func TestDomainEventInvalidationsDiscardPrivatePayloads(t *testing.T) {
	secret := "event-secret-not-for-status"
	cases := []struct {
		name   string
		result ComponentInvalidation
		want   statussync.TargetID
	}{
		{"agent", ComponentInvalidationForAgentEvent(agent.Event{Agent: agent.Snapshot{ID: "agent_1", WorkspaceID: "ws_1", Result: secret, Error: secret}}), "agent:agent_1"},
		{"approval", ComponentInvalidationForApprovalEvent(approval.Event{WorkspaceID: "ws_1", Subject: approval.EventSubjectRequest, RequestID: "request_1", TargetTool: secret}), "approval:request_1"},
		{"execution", ComponentInvalidationForExecutionEvent(shell.ExecutionFeedEvent{Type: "started", WorkspaceID: "ws_1", ExecutionID: "execution_1", Data: secret}), "execution:execution_1"},
		{"process", ComponentInvalidationForProcessTerminal(shell.BackgroundWorkTerminalEvent{WorkspaceID: "ws_1", ProcessID: "process_1", Tool: secret}), "process:process_1"},
	}
	for _, tt := range cases {
		if len(tt.result.Targets) != 1 || tt.result.Targets[0] != tt.want {
			t.Fatalf("%s invalidation: %+v", tt.name, tt.result)
		}
		data, err := json.Marshal(tt.result)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(data), secret) || strings.Contains(string(data), "ws_1") {
			t.Fatalf("%s event invalidation leaked payload: %s", tt.name, data)
		}
	}
	if got := ComponentInvalidationForExecutionEvent(shell.ExecutionFeedEvent{Type: "output", WorkspaceID: "ws_1", ExecutionID: "execution_1", Data: secret}); len(got.Targets) != 0 {
		t.Fatal("high-frequency private execution output triggered status invalidation")
	}
	if got := ComponentInvalidationForAgentEvent(agent.Event{Agent: agent.Snapshot{ID: "bad path/", WorkspaceID: "ws_1"}}); len(got.Targets) != 0 {
		t.Fatal("invalid agent ID entered status invalidation feed")
	}
	if got := ComponentInvalidationForApprovalEvent(approval.Event{Subject: approval.EventSubjectRequest, RequestID: "request_1"}); len(got.Targets) != 0 {
		t.Fatal("unscoped approval event entered status invalidation feed")
	}
}
