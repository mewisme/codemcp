package controlserver_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"
	"testing"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/configformat"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/controlserver"
)

func TestManagedAgentReasoningControlRequiresOperatorTokenAndTypedPagination(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	const agentID = "agent_0123456789abcdef"
	const privateText = "private managed-agent reasoning"
	var dispatches int
	dispatcher := application.NewDispatcher()
	if err := dispatcher.Register(capability.ManagedAgentReasoning, func(_ context.Context, input any) (any, error) {
		dispatches++
		value, ok := input.(application.ManagedAgentReasoningInput)
		if !ok || value.AgentID != agentID || value.AfterSequence != 18446744073709551615 || value.TimeoutMS != 123 {
			t.Fatalf("unexpected reasoning input: %#v", input)
		}
		return managedagent.ReasoningPage{Entries: []managedagent.ReasoningEntry{{AgentID: agentID, Sequence: 2, Content: privateText}}, LatestSequence: 2, HistoryComplete: true}, nil
	}); err != nil {
		t.Fatal(err)
	}
	server, err := controlserver.Start(controlserver.Options{
		Operations: dispatcher,
		Reload: func(context.Context) (runtimecontrol.ReloadResult, error) {
			return runtimecontrol.ReloadResult{PID: os.Getpid()}, nil
		},
		Status:    func() runtimecontrol.RuntimeStatus { return runtimecontrol.RuntimeStatus{PID: os.Getpid()} },
		Shutdown:  func() {},
		ClearLogs: func() error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	path := "/agents/reasoning?id=" + agentID + "&after_sequence=18446744073709551615&timeout_ms=123"
	for _, token := range []string{"", "wrong-token"} {
		request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+server.State().Address+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		if token != "" {
			request.Header.Set("Authorization", "Bearer "+token)
		}
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		if response.StatusCode != http.StatusUnauthorized {
			t.Fatalf("token %q: status=%d want=401", token, response.StatusCode)
		}
	}
	request, err := http.NewRequestWithContext(t.Context(), http.MethodPost, "http://"+server.State().Address+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+server.State().Token)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusMethodNotAllowed || dispatches != 0 {
		t.Fatalf("POST status=%d dispatches=%d", response.StatusCode, dispatches)
	}
	var page managedagent.ReasoningPage
	if _, err := runtimecontrol.Request(t.Context(), http.MethodGet, path, nil, &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Entries) != 1 || page.Entries[0].Content != privateText || !page.HistoryComplete || dispatches != 1 {
		t.Fatalf("reasoning page=%+v dispatches=%d", page, dispatches)
	}
	request, err = http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+server.State().Address+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+server.State().Token)
	response, err = http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("sensitive reasoning is cacheable: %q", response.Header.Get("Cache-Control"))
	}
	for _, invalid := range []string{
		"after_sequence=-1", "after_sequence=18446744073709551616", "after_sequence=abc",
		"timeout_ms=abc", "timeout_ms=9999999999999999999999999",
	} {
		var ignored managedagent.ReasoningPage
		_, err := runtimecontrol.Request(t.Context(), http.MethodGet, "/agents/reasoning?id="+agentID+"&"+invalid, nil, &ignored)
		if err == nil || !strings.Contains(err.Error(), "invalid ") {
			t.Fatalf("invalid %q accepted: %v", invalid, err)
		}
	}
	if dispatches != 2 {
		t.Fatalf("invalid queries reached handler: dispatches=%d", dispatches)
	}
}

type reasoningControlBackend struct{}

func (reasoningControlBackend) ID() managedagent.BackendID {
	return managedagent.BackendID(managedagent.ReasoningSourceBackend)
}
func (reasoningControlBackend) Ready(context.Context) (managedagent.Readiness, error) {
	return managedagent.Readiness{Available: true, Capacity: managedagent.Capacity{MaxParallel: 2}}, nil
}
func (reasoningControlBackend) Spawn(_ context.Context, input managedagent.BackendSpawnRequest) (managedagent.Handle, error) {
	return string(input.AgentID), nil
}
func (reasoningControlBackend) Send(context.Context, managedagent.Handle, managedagent.Message) error {
	return nil
}
func (reasoningControlBackend) Snapshot(context.Context, managedagent.Handle) (managedagent.BackendSnapshot, error) {
	return managedagent.BackendSnapshot{Phase: managedagent.BackendPhaseWorking}, nil
}
func (reasoningControlBackend) Cancel(context.Context, managedagent.Handle) error { return nil }
func (reasoningControlBackend) Close(context.Context, managedagent.Handle) error  { return nil }

func TestManagedAgentReasoningControlUsesPrivilegedServiceAndPreservesOwnerScope(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, err := managedagent.NewManager(managedagent.ManagerOptions{DefaultBackend: managedagent.BackendID(managedagent.ReasoningSourceBackend)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = manager.Shutdown(context.Background()) })
	if err := manager.RegisterBackend(reasoningControlBackend{}); err != nil {
		t.Fatal(err)
	}
	owners := make([]managedagent.Controller, 2)
	agents := make([]managedagent.Snapshot, 2)
	for i, session := range []string{"session-one", "session-two"} {
		owner, err := managedagent.NewMCPController(session)
		if err != nil {
			t.Fatal(err)
		}
		owners[i] = owner
		agents[i], err = manager.Spawn(t.Context(), owner, managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{
			WorkspaceID: "ws_reasoning", Prompt: "reasoning control test",
		}})
		if err != nil {
			t.Fatal(err)
		}
		if !manager.ObserveBackendReasoning(agents[i].ID, agents[i].AttemptGeneration, "private reasoning "+session) {
			t.Fatal("failed to publish private reasoning")
		}
	}
	if _, err := manager.ReasoningRead(t.Context(), owners[0], agents[1].ID, 0, 0); !errors.Is(err, managedagent.ErrAgentNotFound) {
		t.Fatalf("cross-owner read error=%v, want not found", err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindManagedAgentOperations(dispatcher, application.NewManagedAgentService(manager, nil)); err != nil {
		t.Fatal(err)
	}
	server, err := controlserver.Start(controlserver.Options{
		Operations: dispatcher,
		Reload: func(context.Context) (runtimecontrol.ReloadResult, error) {
			return runtimecontrol.ReloadResult{PID: os.Getpid()}, nil
		},
		Status:    func() runtimecontrol.RuntimeStatus { return runtimecontrol.RuntimeStatus{PID: os.Getpid()} },
		Shutdown:  func() {},
		ClearLogs: func() error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	for i, agent := range agents {
		var page managedagent.ReasoningPage
		path := "/agents/reasoning?id=" + string(agent.ID)
		if _, err := runtimecontrol.Request(t.Context(), http.MethodGet, path, nil, &page); err != nil {
			t.Fatal(err)
		}
		privateText := "private reasoning " + []string{"session-one", "session-two"}[i]
		if len(page.Entries) != 1 || page.Entries[0].Content != privateText || page.Entries[0].AgentID != agent.ID || page.LatestSequence != 1 {
			t.Fatalf("operator read for %s: %+v", agent.ID, page)
		}
		var public managedagent.Snapshot
		if _, err := runtimecontrol.Request(t.Context(), http.MethodGet, "/agents/get?id="+string(agent.ID), nil, &public); err != nil {
			t.Fatal(err)
		}
		encoded, err := json.Marshal(public)
		if err != nil || strings.Contains(string(encoded), privateText) {
			t.Fatalf("private reasoning leaked in status: %s (error=%v)", encoded, err)
		}
		if _, err := runtimecontrol.Request(t.Context(), http.MethodGet, path+"&after_sequence=1", nil, &page); err != nil || len(page.Entries) != 0 || page.LatestSequence != 1 {
			t.Fatalf("reasoning cursor: page=%+v error=%v", page, err)
		}
		if _, err := runtimecontrol.Request(t.Context(), http.MethodGet, path+"&after_sequence=1&timeout_ms=5", nil, &page); err != nil || len(page.Entries) != 0 || page.LatestSequence != 1 {
			t.Fatalf("reasoning long-poll timeout: page=%+v error=%v", page, err)
		}
	}
	for _, invalid := range []string{
		"/agents/reasoning", "/agents/reasoning?id=agent_invalid",
		"/agents/reasoning?id=" + string(agents[0].ID) + "&timeout_ms=-1",
		"/agents/reasoning?id=" + string(agents[0].ID) + "&timeout_ms=10001",
	} {
		var page managedagent.ReasoningPage
		if _, err := runtimecontrol.Request(t.Context(), http.MethodGet, invalid, nil, &page); err == nil {
			t.Fatalf("accepted invalid reasoning request %q", invalid)
		}
	}
}
