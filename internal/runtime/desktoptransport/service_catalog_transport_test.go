package desktoptransport

import (
	"context"
	"encoding/json"
	"os"
	"reflect"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/configformat"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/controlserver"
)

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
