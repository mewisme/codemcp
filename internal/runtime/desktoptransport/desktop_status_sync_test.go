package desktoptransport

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

func TestDesktopStatusSyncBoundSnapshotDeltaResyncAndDenials(t *testing.T) {
	const run = "run_status_bound"
	hub, err := statussync.NewHub(run, statussync.HubOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	target := statussync.BoundTarget{
		RunID: run, WorkspaceID: "ws_allowed",
		Target: statussync.Target{
			ID: "agent:alpha", Kind: statussync.KindAgent, Owner: "agent.manager",
			Phase: statussync.PhaseRunning, Health: statussync.HealthUnknown,
			ObservedAt: time.Now().UTC(),
		},
	}
	forbidden := target
	forbidden.WorkspaceID = "ws_denied"
	forbidden.Target.ID = "agent:secret"
	if _, _, err := hub.Apply([]statussync.BoundTarget{target, forbidden}); err != nil {
		t.Fatal(err)
	}
	scope := func(context.Context) (statussync.Scope, error) {
		return statussync.NewScope(statussync.Grant{
			SubjectKind: statussync.SubjectDesktopOperator,
			PrincipalID: "desktop_principal", RunID: run,
			WorkspaceIDs: []string{"ws_allowed"}, AllTargets: true,
		})
	}
	dispatcher := &fakeOperationDispatcher{bound: map[capability.ID]bool{capability.RuntimeStatusSync: true}}
	server := &Server{
		statusHub: hub, statusScope: scope, statusSlots: make(chan struct{}, 4),
		operations: dispatcher,
	}
	binding := desktopprotocol.SessionBinding{RunID: desktopprotocol.RunID(run)}
	query := func(input any) desktopprotocol.Envelope {
		t.Helper()
		data, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		wrapped, err := json.Marshal(InvokePayload{Input: data})
		if err != nil {
			t.Fatal(err)
		}
		return server.handleDesktopStatusSync(t.Context(), binding, desktopprotocol.Envelope{
			Name: string(capability.RuntimeStatusSync), RequestID: "req_status", Payload: wrapped,
		})
	}
	decode := func(envelope desktopprotocol.Envelope) statussync.Response {
		t.Helper()
		if envelope.Error != nil {
			t.Fatalf("status read failed: %+v", envelope.Error)
		}
		var response statussync.Response
		if err := json.Unmarshal(envelope.Payload, &response); err != nil {
			t.Fatal(err)
		}
		if err := response.Validate(); err != nil {
			t.Fatal(err)
		}
		return response
	}
	full := decode(query(map[string]any{"workspace_id": "ws_allowed"}))
	if full.Mode != statussync.ModeFull || len(full.Targets) != 1 || full.Targets[0].ID != "agent:alpha" || full.SchemaVersion != 1 {
		t.Fatalf("unauthorized or invalid full projection: %+v", full)
	}
	unchanged := decode(query(map[string]any{"workspace_id": "ws_allowed", "since": full.Cursor}))
	if unchanged.Mode != statussync.ModeDelta || unchanged.Changed || len(unchanged.Targets) != 0 {
		t.Fatalf("unchanged delta: %+v", unchanged)
	}
	target.Target.Phase = statussync.PhaseReady
	target.Target.Health = statussync.HealthHealthy
	target.Target.Ready = true
	if _, _, err := hub.Apply([]statussync.BoundTarget{target, forbidden}); err != nil {
		t.Fatal(err)
	}
	delta := decode(query(map[string]any{"workspace_id": "ws_allowed", "since": full.Cursor}))
	if delta.Mode != statussync.ModeDelta || len(delta.Targets) != 1 || !delta.Targets[0].Ready {
		t.Fatalf("lost canonical change: %+v", delta)
	}
	resync := decode(query(map[string]any{"workspace_id": "ws_allowed", "since": "invalid_cursor"}))
	if !resync.ResyncRequired || resync.Mode != statussync.ModeFull {
		t.Fatalf("invalid cursor did not trigger resync: %+v", resync)
	}
	for _, input := range []any{
		map[string]any{"target": "agent:secret"},
		map[string]any{"workspace_id": "ws_denied"},
	} {
		if response := query(input); response.Error == nil || response.Error.Code != desktopprotocol.ErrorNotFound {
			t.Fatalf("forbidden status read was not indistinguishable from absent: %+v", response.Error)
		}
	}
	for _, input := range []any{
		map[string]any{"target": "agent:alpha", "targets": []string{"agent:alpha"}},
		map[string]any{"wait_ms": 25001},
		map[string]any{"targets": []string{"agent:alpha", "agent:alpha"}},
		map[string]any{"page_after": "agent:alpha"},
	} {
		if response := query(input); response.Error == nil || response.Error.Code != desktopprotocol.ErrorInvalidArgument {
			t.Fatalf("malformed query accepted: %+v", response)
		}
	}
	stale := binding
	stale.RunID = "run_replaced"
	if response := server.handleDesktopStatusSync(t.Context(), stale, desktopprotocol.Envelope{
		Name: string(capability.RuntimeStatusSync), RequestID: "req_stale",
	}); response.Error == nil || response.Error.Code != desktopprotocol.ErrorStaleSession {
		t.Fatalf("wrong run accepted: %+v", response)
	}
	if dispatcher.callCount() != 0 {
		t.Fatal("status sync bypassed read-only status hub through operation mutation dispatcher")
	}
}

func TestDesktopStatusSyncAllTargetPaginationPreservesSignedCursorAndGrant(t *testing.T) {
	const run = "run_page"
	hub, err := statussync.NewHub(run, statussync.HubOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	var targets []statussync.BoundTarget
	for i := 0; i < 27; i++ {
		targets = append(targets, statussync.BoundTarget{
			RunID: run,
			Target: statussync.Target{
				ID:   statussync.TargetID(fmt.Sprintf("service:item%03d", i)),
				Kind: statussync.KindService, Owner: "runtime.owner",
				Phase: statussync.PhaseRunning, Health: statussync.HealthUnknown,
				ObservedAt: time.Now().UTC(),
			},
		})
	}
	if _, _, err := hub.Apply(targets); err != nil {
		t.Fatal(err)
	}
	server := &Server{
		statusHub:   hub,
		statusSlots: make(chan struct{}, 2),
		operations:  &fakeOperationDispatcher{bound: map[capability.ID]bool{capability.RuntimeStatusSync: true}},
		statusScope: func(context.Context) (statussync.Scope, error) {
			return statussync.NewScope(statussync.Grant{SubjectKind: statussync.SubjectDesktopOperator, PrincipalID: "page_operator",
				RunID: run, AllTargets: true, IncludeGlobal: true})
		},
	}
	binding := desktopprotocol.SessionBinding{RunID: desktopprotocol.RunID(run)}
	request := func(input any) desktopprotocol.Envelope {
		encoded, _ := json.Marshal(input)
		payload, _ := json.Marshal(InvokePayload{Input: encoded})
		return server.handleDesktopStatusSync(t.Context(), binding, desktopprotocol.Envelope{Name: string(capability.RuntimeStatusSync), RequestID: "req_page", Payload: payload})
	}
	first := request(map[string]any{})
	if first.Error != nil {
		t.Fatal(first.Error)
	}
	var page statussync.Response
	if err := json.Unmarshal(first.Payload, &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Targets) != desktopStatusPageLimit || page.NextPage == "" {
		t.Fatalf("unbounded or incomplete first page: %+v", page)
	}
	second := request(map[string]any{"page_after": page.NextPage, "page_cursor": page.Cursor})
	if second.Error != nil {
		t.Fatal(second.Error)
	}
	var tail statussync.Response
	if err := json.Unmarshal(second.Payload, &tail); err != nil {
		t.Fatal(err)
	}
	if len(tail.Targets) != 3 || tail.NextPage != "" || tail.Cursor != page.Cursor {
		t.Fatalf("pagination broke scope/revision: %+v", tail)
	}
	denied := request(map[string]any{"page_after": page.NextPage, "page_cursor": "unsigned"})
	if denied.Error == nil || denied.Error.Code != desktopprotocol.ErrorConflict || !denied.Error.Stale {
		t.Fatalf("unsigned page cursor accepted: %+v", denied)
	}
}

func TestDesktopStatusSyncFailsClosedOnAuthorityAndBackpressure(t *testing.T) {
	hub, err := statussync.NewHub("run_scope", statussync.HubOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	server := &Server{statusHub: hub, statusSlots: make(chan struct{}, 1),
		operations: &fakeOperationDispatcher{bound: map[capability.ID]bool{capability.RuntimeStatusSync: true}}}
	binding := desktopprotocol.SessionBinding{RunID: "run_scope"}
	data := json.RawMessage(`{"input":{}}`)
	request := desktopprotocol.Envelope{Name: string(capability.RuntimeStatusSync), RequestID: "req_missing_scope", Payload: data}
	if reply := server.handleDesktopStatusSync(t.Context(), binding, request); reply.Error == nil || reply.Error.Code != desktopprotocol.ErrorUnsupported {
		t.Fatalf("missing server authority succeeded: %+v", reply)
	}
	server.statusScope = func(context.Context) (statussync.Scope, error) {
		return statussync.Scope{}, context.Canceled
	}
	if reply := server.handleDesktopStatusSync(t.Context(), binding, request); reply.Error == nil || reply.Error.Code != desktopprotocol.ErrorUnavailable {
		t.Fatalf("scope resolver failure succeeded: %+v", reply)
	}
	server.statusSlots <- struct{}{}
	if reply := server.handleDesktopStatusSync(t.Context(), binding, request); reply.Error == nil || reply.Error.Code != desktopprotocol.ErrorUnavailable {
		t.Fatalf("status waiter limit was bypassed: %+v", reply)
	}
	<-server.statusSlots
}
