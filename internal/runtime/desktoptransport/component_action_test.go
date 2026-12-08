package desktoptransport

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

type componentActionFixture struct {
	server  *Server
	binding desktopprotocol.SessionBinding
	calls   *[]DesktopComponentActionInput
}

func newComponentActionFixture(t *testing.T, scope statussync.Scope, handler func(DesktopComponentActionInput) (json.RawMessage, error)) componentActionFixture {
	t.Helper()
	const run = "run_component_action"
	hub, err := statussync.NewHub(run, statussync.HubOptions{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(hub.Close)
	calls := &[]DesktopComponentActionInput{}
	var callback ComponentActionHandler
	if handler != nil {
		callback = func(_ context.Context, binding desktopprotocol.SessionBinding, _ desktopprotocol.RequestID, _ statussync.Scope, input DesktopComponentActionInput) (json.RawMessage, error) {
			if binding.RunID != run {
				t.Errorf("callback received foreign run %q", binding.RunID)
			}
			*calls = append(*calls, input)
			return handler(input)
		}
	}
	return componentActionFixture{
		binding: desktopprotocol.SessionBinding{RunID: run},
		calls:   calls,
		server: &Server{
			statusHub: hub, componentAction: callback,
			statusScope: func(context.Context) (statussync.Scope, error) { return scope, nil },
		},
	}
}

func componentActionScope(t *testing.T, kind statussync.SubjectKind, targets ...statussync.TargetID) statussync.Scope {
	t.Helper()
	grant := statussync.Grant{SubjectKind: kind, PrincipalID: "desktop_principal", RunID: "run_component_action", IncludeGlobal: true, TargetIDs: targets}
	if kind == statussync.SubjectManagedAgent {
		grant.IncludeGlobal = false
		grant.WorkspaceIDs = []string{"ws_agent"}
		grant.AgentID, grant.ClaimGeneration, grant.ClaimActive = "agent_a", 1, true
		grant.ClaimStillValid = func(string, uint64) bool { return true }
	}
	scope, err := statussync.NewScope(grant)
	if err != nil {
		t.Fatal(err)
	}
	return scope
}

func restartRequest(t *testing.T, payload InvokePayload) desktopprotocol.Envelope {
	t.Helper()
	return desktopprotocol.Envelope{
		Name: string(capability.RuntimeServiceRestart), RequestID: "req_component_action",
		Payload: mustJSON(t, payload),
	}
}

func validRestartInput(t *testing.T) json.RawMessage {
	t.Helper()
	return mustJSON(t, DesktopComponentActionInput{
		Target: "service:tunnel", Action: statussync.ActionRestart,
		ExpectedRunGeneration: 3, ExpectedTargetGeneration: 7,
		IdempotencyKey: "restart_tunnel_1", ConfirmDisruption: true,
	})
}

func okReceipt(DesktopComponentActionInput) (json.RawMessage, error) {
	return json.RawMessage(`{"id":"op_aaaaaaaaaaaaaaaaaaaaaaaa"}`), nil
}

func TestDesktopComponentActionRequiresConfirmedStrictFencedInput(t *testing.T) {
	scope := componentActionScope(t, statussync.SubjectDesktopOperator, "service:tunnel")
	fixture := newComponentActionFixture(t, scope, okReceipt)
	const tail = `"expected_run_generation":3,"expected_target_generation":7,"idempotency_key":"k1","confirm_disruption":true`
	cases := map[string]InvokePayload{
		"unconfirmed":        {Input: validRestartInput(t)},
		"unknown run field":  {Input: json.RawMessage(`{"target":"service:tunnel","action":"restart",` + tail + `,"run_id":"run_other"}`), Confirmed: true},
		"legacy name input":  {Input: json.RawMessage(`{"Name":"tunnel"}`), Confirmed: true},
		"missing run fence":  {Input: json.RawMessage(`{"target":"service:tunnel","action":"restart","expected_target_generation":7,"idempotency_key":"k1","confirm_disruption":true}`), Confirmed: true},
		"missing key":        {Input: json.RawMessage(`{"target":"service:tunnel","action":"restart","expected_run_generation":3,"expected_target_generation":7,"confirm_disruption":true}`), Confirmed: true},
		"unsafe key":         {Input: json.RawMessage(`{"target":"service:tunnel","action":"restart","expected_run_generation":3,"expected_target_generation":7,"idempotency_key":"a/../b","confirm_disruption":true}`), Confirmed: true},
		"invalid target":     {Input: json.RawMessage(`{"target":"service:../x","action":"restart",` + tail + `}`), Confirmed: true},
		"unsupported action": {Input: json.RawMessage(`{"target":"service:tunnel","action":"reset",` + tail + `}`), Confirmed: true},
	}
	for name, payload := range cases {
		t.Run(name, func(t *testing.T) {
			response := fixture.server.handleRequest(t.Context(), fixture.binding, restartRequest(t, payload))
			if response.Error == nil || response.Error.Code != desktopprotocol.ErrorInvalidArgument {
				t.Fatalf("invalid request was accepted: %+v", response)
			}
		})
	}
	if len(*fixture.calls) != 0 {
		t.Fatalf("owner invoked for rejected input: %+v", *fixture.calls)
	}
}

func TestDesktopComponentActionNeverReachesOwnerWithoutDirectOperatorScopeForTarget(t *testing.T) {
	payload := InvokePayload{Input: validRestartInput(t), Confirmed: true}
	t.Run("managed agent scope", func(t *testing.T) {
		scope := componentActionScope(t, statussync.SubjectManagedAgent, "service:tunnel")
		fixture := newComponentActionFixture(t, scope, okReceipt)
		response := fixture.server.handleRequest(t.Context(), fixture.binding, restartRequest(t, payload))
		if response.Error == nil || response.Error.Code != desktopprotocol.ErrorNotFound || len(*fixture.calls) != 0 {
			t.Fatalf("managed agent reached owner: %+v", response)
		}
	})
	t.Run("target outside granted scope", func(t *testing.T) {
		scope := componentActionScope(t, statussync.SubjectDesktopOperator, "service:telegram")
		fixture := newComponentActionFixture(t, scope, okReceipt)
		response := fixture.server.handleRequest(t.Context(), fixture.binding, restartRequest(t, payload))
		if response.Error == nil || response.Error.Code != desktopprotocol.ErrorNotFound || len(*fixture.calls) != 0 {
			t.Fatalf("ungranted target reached owner: %+v", response)
		}
	})
	t.Run("session run differs from status run", func(t *testing.T) {
		scope := componentActionScope(t, statussync.SubjectDesktopOperator, "service:tunnel")
		fixture := newComponentActionFixture(t, scope, okReceipt)
		other := fixture.binding
		other.RunID = "run_replaced"
		response := fixture.server.handleRequest(t.Context(), other, restartRequest(t, payload))
		if response.Error == nil || !response.Error.Stale || len(*fixture.calls) != 0 {
			t.Fatalf("stale run reached owner: %+v", response)
		}
	})
}

func TestDesktopComponentActionWithoutOwnerNeverFallsBackToLegacyRestart(t *testing.T) {
	scope := componentActionScope(t, statussync.SubjectDesktopOperator, "service:tunnel")
	fixture := newComponentActionFixture(t, scope, nil)
	legacy := &fakeOperationDispatcher{bound: map[capability.ID]bool{capability.RuntimeServiceRestart: true}}
	fixture.server.operations = legacy
	payload := InvokePayload{
		Input:     mustJSON(t, application.RuntimeServiceRestartInput{Name: "tunnel"}),
		Confirmed: true,
	}
	response := fixture.server.handleRequest(t.Context(), fixture.binding, restartRequest(t, payload))
	if response.Error == nil || response.Error.Code != desktopprotocol.ErrorUnsupported {
		t.Fatalf("missing component owner did not report unsupported: %+v", response)
	}
	if _, err := dispatchDesktopOperation(t.Context(), legacy, string(capability.RuntimeServiceRestart), mustJSON(t, payload)); application.ErrorCodeOf(err) != application.ErrorUnsupported {
		t.Fatalf("generic Desktop dispatch accepted legacy restart: %v", err)
	}
	if legacy.callCount() != 0 {
		t.Fatalf("legacy /services/restart dispatcher was used: %+v", legacy.calls)
	}
	for _, operation := range BuildOperationCatalog(fixture.server.catalogDispatcher()).Operations {
		if operation.ID == capability.RuntimeServiceRestart && operation.Readiness.Ready {
			t.Fatalf("restart advertised ready without a component action owner: %+v", operation.Readiness)
		}
	}
}

func TestDesktopComponentActionReturnsOwnerReceiptAndMapsOwnerFailures(t *testing.T) {
	scope := componentActionScope(t, statussync.SubjectDesktopOperator, "service:tunnel")
	receipt := json.RawMessage(`{"id":"op_aaaaaaaaaaaaaaaaaaaaaaaa","run_id":"run_component_action","target":"service:tunnel","action":"restart","run_generation":3,"target_generation":7,"step":"ready"}`)
	var failure error
	fixture := newComponentActionFixture(t, scope, func(DesktopComponentActionInput) (json.RawMessage, error) {
		return receipt, failure
	})
	payload := InvokePayload{Input: validRestartInput(t), Confirmed: true}
	response := fixture.server.handleRequest(t.Context(), fixture.binding, restartRequest(t, payload))
	if response.Error != nil || string(response.Payload) != string(receipt) {
		t.Fatalf("receipt was not returned verbatim: %+v", response)
	}
	got := *fixture.calls
	if len(got) != 1 || got[0].IdempotencyKey != "restart_tunnel_1" || !got[0].ConfirmDisruption ||
		got[0].ExpectedRunGeneration != 3 || got[0].ExpectedTargetGeneration != 7 {
		t.Fatalf("owner did not receive the full fenced input: %+v", got)
	}
	failure = &application.OperationError{Code: application.ErrorConflict, Err: errors.New("generation changed")}
	response = fixture.server.handleRequest(t.Context(), fixture.binding, restartRequest(t, payload))
	if response.Error == nil || response.Error.Code != desktopprotocol.ErrorConflict || len(response.Payload) != 0 {
		t.Fatalf("owner conflict was not reported safely: %+v", response)
	}
}
