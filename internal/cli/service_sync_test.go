package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

func cliSyncTarget(ready bool) statussync.BoundTarget {
	phase, health := statussync.PhaseStarting, statussync.HealthUnknown
	if ready {
		phase, health = statussync.PhaseReady, statussync.HealthHealthy
	}
	return statussync.BoundTarget{RunID: "run_cli_sync", Target: statussync.Target{
		ID: "service:tunnel", Kind: statussync.KindService, Owner: "tunnel.Client", Phase: phase, Health: health, Ready: ready, ObservedAt: time.Now().UTC(), Actions: []statussync.Eligibility{},
	}}
}

func cliSyncServer(t *testing.T, readyOnRestart bool) (*statussync.Hub, *atomic.Int32) {
	t.Helper()
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	hub, err := statussync.NewHub("run_cli_sync", statussync.HubOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := hub.Apply([]statussync.BoundTarget{cliSyncTarget(false)}); err != nil {
		t.Fatal(err)
	}
	var restartCount atomic.Int32
	server, err := startRuntimeControl(runtimeControlOptions{
		RunID: "run_cli_sync", StatusHub: hub,
		StatusScope: func(context.Context) (statussync.Scope, error) {
			return statussync.NewScope(statussync.Grant{SubjectKind: statussync.SubjectRuntimeOperator, PrincipalID: "cli_runtime_operator", RunID: "run_cli_sync", AllTargets: true, IncludeGlobal: true})
		},
		Status:   func() runtimeStatusResult { return runtimeStatusResult{PID: os.Getpid(), RunID: "run_cli_sync"} },
		Reload:   func(context.Context) (runtimeReloadResult, error) { return runtimeReloadResult{PID: os.Getpid()}, nil },
		Shutdown: func() {}, ClearLogs: func() error { return nil }, RestartableServices: func() []string { return []string{"tunnel"} },
		RestartService: func(_ context.Context, name string) error {
			if name != "tunnel" {
				return errors.New("owner unavailable")
			}
			restartCount.Add(1)
			if readyOnRestart {
				_, _, err := hub.Apply([]statussync.BoundTarget{cliSyncTarget(true)})
				return err
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close(); hub.Close() })
	return hub, &restartCount
}

func TestServiceStatusCanonicalSingleAllAndJSON(t *testing.T) {
	_, calls := cliSyncServer(t, false)
	command := serviceCommand()
	status, _, err := command.Find([]string{"status"})
	if err != nil || status == nil {
		t.Fatal("status subcommand not registered")
	}
	var output bytes.Buffer
	command.SetOut(&output)
	command.SetErr(&output)
	command.SetArgs([]string{"status", "tunnel", "--json"})
	if err := command.ExecuteContext(t.Context()); err != nil {
		t.Fatal(err)
	}
	var result statussync.Response
	if err := json.Unmarshal(output.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if err := result.Validate(); err != nil || len(result.Targets) != 1 || result.Targets[0].ID != "service:tunnel" || result.Targets[0].Ready {
		t.Fatalf("single status %v: %+v", err, result)
	}
	if calls.Load() != 0 {
		t.Fatal("read-only status performed owner mutation")
	}
	output.Reset()
	command.SetArgs([]string{"status", "--json"})
	if err := command.ExecuteContext(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(output.Bytes(), &result); err != nil || len(result.Targets) != 1 {
		t.Fatalf("all-target query invalid: %s %v", output.String(), err)
	}
	output.Reset()
	command.SetArgs([]string{"status", "service:../private", "--json"})
	if err := command.ExecuteContext(t.Context()); err == nil {
		t.Fatal("unsafe status selector accepted")
	}
}

func TestServiceReconnectAliasesTunnelRestartAndWaitRequiresActualReady(t *testing.T) {
	_, count := cliSyncServer(t, true)
	root := serviceCommand()
	root.SetOut(&bytes.Buffer{})
	root.SetErr(&bytes.Buffer{})
	root.SetArgs([]string{"reconnect", "telegram"})
	if err := root.ExecuteContext(t.Context()); err == nil || count.Load() != 0 {
		t.Fatalf("non-tunnel reconnect called owner: %v count=%d", err, count.Load())
	}
	root.SetArgs([]string{"reconnect", "tunnel", "--wait", "--timeout", "800ms"})
	if err := root.ExecuteContext(t.Context()); err != nil {
		t.Fatalf("fresh readiness not observed after canonical reconnect: %v", err)
	}
	if count.Load() != 1 {
		t.Fatalf("reconnect duplicated underlying restart: %d", count.Load())
	}
}

func TestServiceRestartWaitDoesNotMistakeACKForReadiness(t *testing.T) {
	_, count := cliSyncServer(t, false)
	root := serviceCommand()
	root.SetOut(&bytes.Buffer{})
	root.SetErr(&bytes.Buffer{})
	root.SetArgs([]string{"restart", "tunnel", "--wait", "--timeout", "70ms"})
	if err := root.ExecuteContext(t.Context()); err == nil || !strings.Contains(err.Error(), "readiness not verified") {
		t.Fatalf("ACK became success: %v", err)
	}
	if count.Load() != 1 {
		t.Fatalf("wait made a second restart request: %d", count.Load())
	}
}
