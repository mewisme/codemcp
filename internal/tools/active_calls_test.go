package tools

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"
	"time"

	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestManualCancelStopsOnlySelectedToolCall(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	workspaces := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	registry := NewRegistry()
	started := make(chan string, 2)
	release := make(chan struct{})
	registry.MustRegister("cancel_probe", Schema{
		Name: "cancel_probe", InputSchema: json.RawMessage(`{"type":"object","properties":{"workspace_id":{"type":"string"},"label":{"type":"string"}},"required":["workspace_id"]}`),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		started <- args["label"].(string)
		select {
		case <-ctx.Done():
			return Result{}, ctx.Err()
		case <-release:
			return JSONResult(map[string]any{"ok": true}), nil
		}
	})
	runtime := &Runtime{Registry: registry, Workspaces: workspaces}
	ids := make(chan CallObservation, 4)
	runtime.SetCallObserver(func(o CallObservation) { ids <- o })
	results := make(chan Result, 2)
	for _, label := range []string{"first", "second"} {
		label := label
		go func() {
			result, callErr := runtime.Call(context.Background(), "cancel_probe", map[string]any{"workspace_id": item.ID, "label": label})
			if callErr != nil {
				results <- ErrorResult(callErr)
				return
			}
			results <- result
		}()
	}
	for range 2 {
		select {
		case <-started:
		case <-time.After(3 * time.Second):
			t.Fatal("tool did not begin")
		}
	}
	first := <-ids
	second := <-ids
	if first.Phase != "start" || second.Phase != "start" || first.CallID == second.CallID {
		t.Fatalf("invalid distinct start observations: %+v %+v", first, second)
	}
	if _, err := runtime.CancelToolCall("ws_foreign", first.CallID); !errors.Is(err, ErrToolCallNotActive) {
		t.Fatalf("foreign workspace accepted: %v", err)
	}
	if !runtime.ActiveToolCall(item.ID, second.CallID) {
		t.Fatal("other tool unexpectedly unavailable")
	}
	result, err := runtime.CancelToolCall(item.ID, first.CallID)
	if err != nil || !result.Accepted || result.State != "cancelling" {
		t.Fatalf("cancel result = %+v err %v", result, err)
	}
	if repeated, err := runtime.CancelToolCall(item.ID, first.CallID); err != nil || !repeated.Accepted {
		t.Fatalf("idempotent retry = %+v err %v", repeated, err)
	}
	if runtime.ToolCallCancellationState(item.ID, first.CallID) != "cancelling" {
		t.Fatal("cancellation was not tracked")
	}
	select {
	case got := <-results:
		if !got.IsError {
			t.Fatalf("cancelled tool completed successfully: %+v", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("cancelled call did not return")
	}
	if !runtime.ActiveToolCall(item.ID, second.CallID) {
		t.Fatal("sibling call was cancelled")
	}
	close(release)
	select {
	case got := <-results:
		if got.IsError {
			t.Fatalf("sibling tool failed: %+v", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("sibling call did not return")
	}
	if runtime.ActiveToolCall(item.ID, second.CallID) {
		t.Fatal("finished tool still cancellable")
	}
	if _, err := runtime.CancelToolCall(item.ID, second.CallID); !errors.Is(err, ErrToolCallNotActive) {
		t.Fatalf("terminal call was cancellable: %v", err)
	}
}

func TestManualCancelTerminatesForegroundCommandTree(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell fixture")
	}
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	workspaces := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	shell := shellruntime.NewManager(workspaces, filepath.Join(t.TempDir(), "shell-state"))
	registry := NewRegistry()
	RegisterShellTools(registry, workspaces, shell, shellruntime.NewProcessManager(workspaces, shell))
	toolRuntime := &Runtime{Registry: registry, Workspaces: workspaces}
	started, orphan := filepath.Join(item.Path, "started"), filepath.Join(item.Path, "orphan")
	command := "(sleep 1; printf orphan > " + strconv.Quote(orphan) + ") & printf ready > " + strconv.Quote(started) + "; wait"
	startEvents := make(chan string, 1)
	toolRuntime.SetCallObserver(func(observation CallObservation) {
		if observation.Phase == "start" {
			startEvents <- observation.CallID
		}
	})
	resultCh := make(chan Result, 1)
	go func() {
		result, callErr := toolRuntime.Call(context.Background(), "run_command", map[string]any{
			"workspace_id": item.ID, "command": command,
		})
		if callErr != nil {
			result = ErrorResult(callErr)
		}
		resultCh <- result
	}()
	var callID string
	select {
	case callID = <-startEvents:
	case <-time.After(3 * time.Second):
		t.Fatal("tool call never started")
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		if _, err := os.Stat(started); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("foreground command never started")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, err := toolRuntime.CancelToolCall(item.ID, callID); err != nil {
		t.Fatal(err)
	}
	select {
	case result := <-resultCh:
		if !result.IsError {
			t.Fatalf("cancelled shell returned success: %+v", result)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("foreground command did not terminate")
	}
	time.Sleep(1200 * time.Millisecond)
	if _, err := os.Stat(orphan); err == nil {
		t.Fatal("descendant survived tool-call cancellation")
	} else if !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
}