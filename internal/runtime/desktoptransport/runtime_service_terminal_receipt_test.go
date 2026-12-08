package desktoptransport

import (
	"context"
	"encoding/json"
	"os"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/configformat"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/controlserver"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

func TestDesktopRuntimeRestartAcknowledgementHasNoMatchingTerminalRevision(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })

	const run = "run_service_receipt"
	const targetID = statussync.TargetID("service:synthetic")
	hub, err := statussync.NewHub(run, statussync.HubOptions{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(hub.Close)
	observation := statussync.BoundTarget{
		RunID: run,
		Target: statussync.Target{
			ID: targetID, Kind: statussync.KindService, Owner: "synthetic.owner",
			Phase: statussync.PhaseReady, Health: statussync.HealthHealthy,
			Ready: true, Generation: 4, ObservedAt: time.Now().UTC(),
			Actions: []statussync.Eligibility{{Action: statussync.ActionRestart, Supported: true, Allowed: true}},
		},
	}
	if _, _, err := hub.Apply([]statussync.BoundTarget{observation}); err != nil {
		t.Fatal(err)
	}
	scope, err := statussync.NewScope(statussync.Grant{
		SubjectKind: statussync.SubjectRuntimeOperator, PrincipalID: "synthetic_operator",
		RunID: run, AllTargets: true, IncludeGlobal: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	query := func(ctx context.Context) statussync.Response {
		t.Helper()
		result, err := hub.Query(ctx, statussync.HubQuery{
			RunID: run, Scope: scope, Targets: []statussync.TargetID{targetID},
		})
		if err != nil {
			t.Fatal(err)
		}
		if len(result.Targets) != 1 {
			t.Fatalf("missing target: %+v", result)
		}
		return result
	}
	baseline := query(t.Context())
	restarts := 0
	server, err := controlserver.Start(controlserver.Options{
		RunID: run, StatusHub: hub,
		StatusScope: func(context.Context) (statussync.Scope, error) { return scope, nil },
		Status:      func() runtimecontrol.RuntimeStatus { return runtimecontrol.RuntimeStatus{PID: os.Getpid(), RunID: run} },
		Reload: func(context.Context) (runtimecontrol.ReloadResult, error) {
			return runtimecontrol.ReloadResult{PID: os.Getpid()}, nil
		},
		Shutdown: func() {}, ClearLogs: func() error { return nil },
		RestartService: func(_ context.Context, name string) error {
			if name != "synthetic" {
				t.Errorf("unexpected restart target %q", name)
			}
			restarts++
			return nil
		},
		RestartableServices: func() []string { return []string{"synthetic"} },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })

	dispatcher := application.NewDispatcher()
	if err := application.BindSystemOperations(dispatcher, application.SystemOperationServices{}); err != nil {
		t.Fatal(err)
	}
	legacyPayload := mustJSON(t, InvokePayload{Input: mustJSON(t, application.RuntimeServiceRestartInput{Name: "synthetic"}), Confirmed: true})
	if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(capability.RuntimeServiceRestart), legacyPayload); application.ErrorCodeOf(err) != application.ErrorUnsupported || restarts != 0 {
		t.Fatalf("Desktop generic dispatch must not use the PID-ACK restart path: err=%v restarts=%d", err, restarts)
	}
	// The legacy owner remains for CLI/TUI consumers and still only ACKs.
	result, err := dispatcher.Dispatch(t.Context(), application.DispatchRequest{
		Operation: capability.RuntimeServiceRestart,
		Input:     application.RuntimeServiceRestartInput{Name: "synthetic"},
	})
	if err != nil {
		t.Fatal(err)
	}
	value := result.Value
	ack, ok := value.(application.RuntimeServiceRestartResult)
	if !ok || !ack.OK || ack.Name != "synthetic" || ack.PID != os.Getpid() || restarts != 1 {
		t.Fatalf("Go operator invocation was not acknowledged correctly: %#v restarts=%d", value, restarts)
	}
	encoded, err := json.Marshal(ack)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(encoded, &fields); err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"id", "operation_id", "run_id", "run_generation", "target", "target_generation", "step", "terminal"} {
		if _, exists := fields[forbidden]; exists {
			t.Fatalf("ACK incorrectly claims operation receipt field %q", forbidden)
		}
	}
	afterACK := query(t.Context())
	if afterACK.Revision != baseline.Revision || afterACK.Targets[0].OperationID != "" {
		t.Fatalf("ACK must not establish terminal revision or receipt: baseline=%+v after=%+v", baseline, afterACK)
	}
	waitCtx, cancel := context.WithTimeout(t.Context(), 30*time.Millisecond)
	defer cancel()
	timeoutResult, err := hub.Query(waitCtx, statussync.HubQuery{
		RunID: run, Scope: scope, Targets: []statussync.TargetID{targetID},
		Since: afterACK.Cursor, Wait: 100 * time.Millisecond,
	})
	if err != nil && err != context.DeadlineExceeded {
		t.Fatal(err)
	}
	if timeoutResult.Changed || len(timeoutResult.Targets) != 0 {
		t.Fatalf("timeout must not convert restart ACK to terminal success: %+v", timeoutResult)
	}

	observation.Target.Generation = 5
	observation.Target.OperationID = "op_aaaaaaaaaaaaaaaaaaaaaaaa"
	observation.Target.OperationStep = "ready"
	observation.Target.ObservedAt = time.Now().UTC()
	if _, _, err := hub.Apply([]statussync.BoundTarget{observation}); err != nil {
		t.Fatal(err)
	}
	updated := query(t.Context())
	if updated.Revision <= baseline.Revision || updated.Targets[0].OperationID == "" {
		t.Fatalf("synthetic owner terminal observation was not committed: %+v", updated)
	}
	if updated.Targets[0].Generation != 5 || updated.Targets[0].OperationStep != "ready" {
		t.Fatalf("terminal observation lost owner generation/step: %+v", updated.Targets[0])
	}
	otherRun, err := statussync.NewHub("run_replaced", statussync.HubOptions{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(otherRun.Close)
	if _, err := otherRun.Query(t.Context(), statussync.HubQuery{RunID: run, Scope: scope, Targets: []statussync.TargetID{targetID}}); err == nil {
		t.Fatal("stale run binding must not read replacement hub")
	}
}
