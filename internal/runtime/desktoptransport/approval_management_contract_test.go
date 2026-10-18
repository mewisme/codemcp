//go:build linux

package desktoptransport

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/approval"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/controlguard"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/controlserver"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestDesktopApprovalAuthenticatedGoOwnerAndScopedGrants(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	manager := approval.NewManager("isolated-desktop-approval-owner")
	newRequest := func(caller, workspace, command string, guard controlguard.Code) approval.Request {
		t.Helper()
		challenge, _, err := manager.CreateChallenge(approval.ChallengeInput{
			CallerID: caller, SessionHash: caller + "-session", WorkspaceID: workspace,
			Source: "desktop-test", TargetTool: "run_command",
			Arguments: map[string]any{"workspace_id": workspace, "command": command},
			GuardCode: guard, GuardReason: "synthetic request", Title: "Synthetic approval",
			Command: command, SimilarCommandPattern: "git status **",
		})
		if err != nil {
			t.Fatal(err)
		}
		request, _, err := manager.CreateRequest(challenge.ID, caller, workspace)
		if err != nil {
			t.Fatal(err)
		}
		return request
	}
	grantRequest := newRequest("caller-grant", "ws_a", "git status --short", controlguard.CodeExternalMutation)
	deniedRequest := newRequest("caller-deny", "ws_b", "git status --branch", controlguard.CodeExternalMutation)
	destructiveRequest := newRequest("caller-destructive", "ws_b", "git status --porcelain", controlguard.CodeDestructiveMutation)
	explainer := application.NewApprovalExplainService(manager, nil, func() config.ExplainMode { return config.ExplainOff })
	dispatcher := application.NewDispatcher()
	for _, bind := range []func() error{
		func() error { return application.BindRequestOperations(dispatcher) },
		func() error { return application.BindApprovalExplainOperations(dispatcher, explainer) },
		func() error {
			return application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{})
		},
	} {
		if err := bind(); err != nil {
			t.Fatal(err)
		}
	}
	operations := []capability.ID{
		capability.RequestList, capability.RequestView, capability.RequestApprove, capability.RequestDeny,
		capability.RequestExplain, capability.RequestExplainStatus, capability.RequestExplanationView,
		capability.RequestGrantList, capability.RequestGrantRevoke,
	}
	for _, operation := range operations {
		spec, found := capability.Lookup(operation)
		surface, exposed := spec.Surface(capability.SurfaceDesktop)
		if !found || !exposed || surface.State == capability.SurfaceExempt || !dispatcher.Bound(operation) ||
			(spec.Authorization != capability.AuthorizationReviewer && spec.Authorization != capability.AuthorizationOperator) {
			t.Fatalf("%s lacks authenticated Go Desktop review owner: %+v", operation, spec)
		}
	}
	controlOwner, err := controlserver.Start(controlserver.Options{
		RunID: "run_isolated_approvals", Approvals: manager, Operations: dispatcher,
		Reload:   func(context.Context) (runtimecontrol.ReloadResult, error) { return runtimecontrol.ReloadResult{}, nil },
		Status:   func() runtimecontrol.RuntimeStatus { return runtimecontrol.RuntimeStatus{PID: os.Getpid()} },
		Shutdown: func() {}, ClearLogs: func() error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer controlOwner.Close()
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	control, binding, _ := openControlSession(t, endpointByKind(t, server.Discovery(), EndpointUnixSocket), registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	if socket, ok := control.(net.Conn); ok {
		_ = socket.SetDeadline(time.Now().Add(15 * time.Second))
	}
	sequence := 0
	invoke := func(operation capability.ID, input any, confirmed bool) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: requestID, Name: string(operation),
			Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input), Confirmed: confirmed}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		response, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		if response.Envelope.Kind != desktopprotocol.KindResponse || response.Envelope.RequestID != requestID ||
			response.Envelope.RunID != binding.RunID || response.Envelope.TargetID != binding.TargetID ||
			response.Envelope.SessionID != binding.SessionID {
			t.Fatalf("%s unbound response: %+v", operation, response.Envelope)
		}
		return response.Envelope
	}
	good := func(operation capability.ID, input any, confirmed bool, result any) {
		t.Helper()
		response := invoke(operation, input, confirmed)
		if response.Error != nil {
			t.Fatalf("%s unavailable: %+v", operation, response.Error)
		}
		if err := json.Unmarshal(response.Payload, result); err != nil {
			t.Fatalf("%s malformed: %v", operation, err)
		}
	}
	blocked := func(operation capability.ID, input any, confirmed bool) {
		t.Helper()
		response := invoke(operation, input, confirmed)
		if response.Error == nil || len(response.Payload) != 0 {
			t.Fatalf("%s incorrectly allowed: %+v", operation, response)
		}
	}
	var requests []approval.Request
	good(capability.RequestList, map[string]any{}, false, &requests)
	if len(requests) != 3 {
		t.Fatalf("Go-owned request list=%+v", requests)
	}
	var viewed approval.Request
	good(capability.RequestView, map[string]any{"id": grantRequest.ID}, false, &viewed)
	if viewed.ID != grantRequest.ID || viewed.WorkspaceID != "ws_a" || viewed.Status != approval.StatusPending {
		t.Fatalf("request view=%+v", viewed)
	}
	var explainStatus application.ApprovalExplainStatus
	good(capability.RequestExplainStatus, map[string]any{}, false, &explainStatus)
	if explainStatus.Mode != config.ExplainOff || explainStatus.Available {
		t.Fatalf("offline explanation falsely ready: %+v", explainStatus)
	}
	var explanation application.ApprovalExplanationResult
	good(capability.RequestExplanationView, map[string]any{"id": grantRequest.ID}, false, &explanation)
	if explanation.RequestID != grantRequest.ID || explanation.State != application.ApprovalExplanationNone {
		t.Fatalf("unexpected explanation: %+v", explanation)
	}
	blocked(capability.RequestExplain, map[string]any{"id": grantRequest.ID}, false)
	blocked(capability.RequestExplain, map[string]any{"id": grantRequest.ID}, true)
	for _, id := range []capability.ID{capability.RequestApprove, capability.RequestDeny} {
		spec, _ := capability.Lookup(id)
		if spec.Confirmation.Mode != capability.ConfirmationReview || spec.Authorization != capability.AuthorizationReviewer {
			t.Fatalf("%s lacks explicit reviewer policy: %+v", id, spec)
		}
	}
	blocked(capability.RequestGrantRevoke, map[string]any{"id": grantRequest.ID, "workspace_id": "ws_a"}, false)
	blocked(capability.RequestApprove, map[string]any{"id": destructiveRequest.ID, "allow_similar": true}, true)
	good(capability.RequestView, map[string]any{"id": destructiveRequest.ID}, false, &viewed)
	if viewed.Status != approval.StatusPending {
		t.Fatalf("destructive grant denial mutated request: %+v", viewed)
	}
	var approved approval.Request
	good(capability.RequestApprove, map[string]any{"id": grantRequest.ID, "allow_similar": true, "reason": "synthetic reviewed"}, true, &approved)
	if approved.Status != approval.StatusApproved || !approved.RuntimeSessionGrant || approved.WorkspaceID != "ws_a" {
		t.Fatalf("approved grant=%+v", approved)
	}
	var grants []approval.Request
	good(capability.RequestGrantList, map[string]any{"workspace_id": "ws_b"}, false, &grants)
	if len(grants) != 0 {
		t.Fatalf("cross-workspace grant leak=%+v", grants)
	}
	good(capability.RequestGrantList, map[string]any{"workspace_id": "ws_a"}, false, &grants)
	if len(grants) != 1 || grants[0].ID != grantRequest.ID {
		t.Fatalf("scoped grants=%+v", grants)
	}
	blocked(capability.RequestGrantRevoke, map[string]any{"id": grantRequest.ID, "workspace_id": "ws_b"}, true)
	blocked(capability.RequestGrantRevoke, map[string]any{"id": grantRequest.ID}, true)
	good(capability.RequestGrantList, map[string]any{"workspace_id": "ws_a"}, false, &grants)
	if len(grants) != 1 || grants[0].ID != grantRequest.ID {
		t.Fatalf("rejected cross-workspace revoke changed Go grant: %+v", grants)
	}
	var denied approval.Request
	good(capability.RequestDeny, map[string]any{"id": deniedRequest.ID, "reason": "synthetic denied"}, true, &denied)
	if denied.Status != approval.StatusDenied || denied.WorkspaceID != "ws_b" {
		t.Fatalf("deny result=%+v", denied)
	}
	blocked(capability.RequestApprove, map[string]any{"id": deniedRequest.ID}, true)
	var revoked approval.Request
	good(capability.RequestGrantRevoke, map[string]any{"id": grantRequest.ID, "workspace_id": "ws_a"}, true, &revoked)
	if revoked.ID != grantRequest.ID || revoked.Status != approval.StatusExpired {
		t.Fatalf("revoke result=%+v", revoked)
	}
	good(capability.RequestGrantList, map[string]any{"workspace_id": "ws_a"}, false, &grants)
	if len(grants) != 0 {
		t.Fatalf("revoked grant retained=%+v", grants)
	}
	if bytes.Contains(mustJSON(t, revoked), []byte("caller-grant-session")) {
		t.Fatal("grant leaked caller session hash")
	}
}
