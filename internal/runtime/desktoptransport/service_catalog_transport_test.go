package desktoptransport

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/configformat"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/controlserver"
)

func TestDesktopRuntimeServiceRestartOperatorIntentAndAcknowledgementBoundary(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	var requests []string
	denied := false
	server, err := controlserver.Start(controlserver.Options{
		Status: func() runtimecontrol.RuntimeStatus { return runtimecontrol.RuntimeStatus{PID: os.Getpid()} },
		Reload: func(context.Context) (runtimecontrol.ReloadResult, error) {
			return runtimecontrol.ReloadResult{PID: os.Getpid()}, nil
		},
		Restart: func() {},
		RestartService: func(_ context.Context, name string) error {
			requests = append(requests, name)
			if denied {
				return errors.New("owner denied restart")
			}
			return nil
		},
		Shutdown:            func() {},
		ClearLogs:           func() error { return nil },
		RestartableServices: func() []string { return []string{"tunnel"} },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	dispatcher := application.NewDispatcher()
	if err := application.BindSystemOperations(dispatcher, application.SystemOperationServices{}); err != nil {
		t.Fatal(err)
	}
	spec, ok := capability.Lookup(capability.RuntimeServiceRestart)
	if !ok || spec.Audience != capability.AudienceOperator || spec.Authorization != capability.AuthorizationOperator ||
		!spec.Confirmation.ControlApproval || spec.Kind != capability.KindRuntime || spec.Effects.ReadOnly {
		t.Fatalf("restart lacks operator control approval metadata: %+v", spec)
	}
	if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(capability.RuntimeServiceRestart), mustJSON(t, InvokePayload{Input: mustJSON(t, application.RuntimeServiceRestartInput{Name: "tunnel"}), Confirmed: true})); application.ErrorCodeOf(err) != application.ErrorUnsupported || len(requests) != 0 {
		t.Fatalf("Desktop generic dispatch reached the legacy PID-ACK owner: err=%v calls=%v", err, requests)
	}
	// The legacy owner stays the CLI/TUI adapter contract: input is strict and
	// the result is only an ACK, never an operation receipt.
	invoke := func(input any, _ bool) (any, error) {
		result, err := dispatcher.Dispatch(t.Context(), application.DispatchRequest{Operation: capability.RuntimeServiceRestart, Input: json.RawMessage(mustJSON(t, input))})
		return result.Value, err
	}
	for _, input := range []any{map[string]string{"name": ""}, map[string]string{"name": "tunnel", "workspace_id": "ws_other"}, map[string]string{"name": "tunnel", "run_id": "run_old"}} {
		if _, err := invoke(input, true); err == nil {
			t.Fatalf("invalid or spoofed restart target accepted: %#v", input)
		}
	}
	if len(requests) != 0 {
		t.Fatalf("invalid requests reached Go owner: %v", requests)
	}
	value, err := invoke(application.RuntimeServiceRestartInput{Name: " tunnel "}, true)
	ack, ok := value.(application.RuntimeServiceRestartResult)
	if err != nil || !ok || !ack.OK || ack.Name != "tunnel" || ack.PID != os.Getpid() || !reflect.DeepEqual(requests, []string{"tunnel"}) {
		t.Fatalf("authenticated Go restart intent: value=%#v err=%v calls=%v", value, err, requests)
	}
	encoded, err := json.Marshal(ack)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(encoded, &fields); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"operation_id", "run_id", "target", "workspace_id", "generation", "step", "terminal", "ready"} {
		if _, exists := fields[key]; exists {
			t.Fatalf("restart ACK must not masquerade as verified terminal receipt: %s=%#v", key, fields[key])
		}
	}
	denied = true
	value, err = invoke(application.RuntimeServiceRestartInput{Name: "tunnel"}, true)
	if value != nil || err == nil || len(requests) != 2 {
		t.Fatalf("owner denial propagated incorrectly: value=%#v err=%v requests=%v", value, err, requests)
	}
}

func TestDesktopRuntimeServiceListAuthenticatedOwnerTransportAndPID(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	listed := []string{"tunnel", "upstream:owner:local"}
	calls := struct{ inventory, restart, reload int }{}
	server, err := controlserver.Start(controlserver.Options{
		Status: func() runtimecontrol.RuntimeStatus { return runtimecontrol.RuntimeStatus{PID: os.Getpid()} },
		Reload: func(context.Context) (runtimecontrol.ReloadResult, error) {
			calls.reload++
			return runtimecontrol.ReloadResult{PID: os.Getpid()}, nil
		},
		Restart:             func() { calls.restart++ },
		RestartService:      func(context.Context, string) error { calls.restart++; return nil },
		Shutdown:            func() {},
		ClearLogs:           func() error { return nil },
		RestartableServices: func() []string { calls.inventory++; return append([]string(nil), listed...) },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	dispatcher := application.NewDispatcher()
	if err := application.BindSystemOperations(dispatcher, application.SystemOperationServices{}); err != nil {
		t.Fatal(err)
	}
	read := func() (any, error) {
		return dispatchDesktopOperation(t.Context(), dispatcher, string(capability.RuntimeServiceList), json.RawMessage(`{"input":{}}`))
	}
	value, err := read()
	got, ok := value.(application.RuntimeServiceListResult)
	if err != nil || !ok || got.PID != os.Getpid() || !reflect.DeepEqual(got.Services, listed) {
		t.Fatalf("Desktop operation lost Go control ownership: value=%#v err=%v", value, err)
	}
	state := server.State()
	state.PID++
	bytes, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(server.Path(), bytes, 0600); err != nil {
		t.Fatal(err)
	}
	value, err = read()
	if err == nil || value != nil {
		t.Fatalf("Desktop read accepted mismatched Go PID: value=%#v err=%v", value, err)
	}
	if calls.inventory != 2 || calls.restart != 0 || calls.reload != 0 {
		t.Fatalf("Desktop read caused mutation or unexpected provider calls: %+v", calls)
	}
}
