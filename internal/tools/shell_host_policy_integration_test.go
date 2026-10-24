package tools

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestConfiguredHostModeShellToolsKeepManagedWorkspaceOwnership(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	if runtime.GOOS != "windows" {
		t.Setenv("SHELL", "/bin/sh")
	}

	workspaces := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	first, err := workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	second, err := workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	shell := shellruntime.NewManager(workspaces, filepath.Join(t.TempDir(), "shell-state"))
	processes := shellruntime.NewProcessManagerWithExecutions(workspaces, shell, shell.Executions())
	registry := NewRegistry()
	RegisterShellTools(registry, workspaces, shell, processes)
	server := &Runtime{
		Registry: registry, Workspaces: workspaces, Shell: shell,
		Processes: processes, Executions: shell.Executions(),
	}
	if err := server.ApplyShellPolicySnapshot(shellruntime.AgentSandboxModeHost, nil, nil, []string{}); err != nil {
		t.Fatalf("configure host execution mode: %v", err)
	}

	var agentIDs [16]byte
	if _, err := rand.Read(agentIDs[:]); err != nil {
		t.Fatal(err)
	}
	firstOwner := shellruntime.AgentIdentity{ID: "agent_" + hex.EncodeToString(agentIDs[:8]), Generation: 1}
	secondOwner := shellruntime.AgentIdentity{ID: "agent_" + hex.EncodeToString(agentIDs[8:]), Generation: 1}
	firstCtx := shellruntime.WithAgentIdentity(context.Background(), firstOwner)
	secondCtx := shellruntime.WithAgentIdentity(context.Background(), secondOwner)
	t.Cleanup(func() {
		defer processes.CloseSubscriptions()
		for _, identity := range []shellruntime.AgentIdentity{firstOwner, secondOwner} {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			err := processes.CleanupAgentResources(ctx, identity)
			cancel()
			if err != nil {
				t.Errorf("cleanup managed shell resources for %s: %v", identity.ID, err)
			}
		}
	})

	call := func(ctx context.Context, name, workspaceID string, args map[string]any) Result {
		t.Helper()
		if args == nil {
			args = map[string]any{}
		}
		args["workspace_id"] = workspaceID
		result, err := server.Call(ctx, name, args)
		if err != nil || result.IsError {
			t.Fatalf("%s in workspace %s: result=%#v err=%v", name, workspaceID, result, err)
		}
		return result
	}

	for _, tc := range []struct {
		name, workspaceID, root, marker string
		ctx                             context.Context
	}{
		{name: "first", workspaceID: first.ID, root: first.Path, marker: "managed-host-first", ctx: firstCtx},
		{name: "second", workspaceID: second.ID, root: second.Path, marker: "managed-host-second", ctx: secondCtx},
	} {
		t.Run(tc.name, func(t *testing.T) {
			status := call(tc.ctx, "shell_status", tc.workspaceID, nil).StructuredContent.(shellruntime.Status)
			if status.ExecutionMode != shellruntime.AgentSandboxModeHost || filepath.Clean(status.CWD) != filepath.Clean(tc.root) {
				t.Fatalf("managed shell status=%#v, root=%q", status, tc.root)
			}
			foreground := call(tc.ctx, "run_command", tc.workspaceID, map[string]any{"command": "echo " + tc.marker}).StructuredContent.(shellruntime.ExecResult)
			if foreground.ExitCode != 0 || foreground.TimedOut || !strings.Contains(foreground.Stdout, tc.marker) || filepath.Clean(foreground.CWD) != filepath.Clean(tc.root) {
				t.Fatalf("managed host run_command result=%#v", foreground)
			}
		})
	}

	sub := processes.SubscribeTerminal()
	defer processes.UnsubscribeTerminal(sub)
	firstStart := call(firstCtx, "start_process", first.ID, map[string]any{"command": "echo managed-host-process-first"}).StructuredContent.(shellruntime.StartResult)
	secondStart := call(secondCtx, "start_process", second.ID, map[string]any{"command": "echo managed-host-process-second"}).StructuredContent.(shellruntime.StartResult)
	for _, tc := range []struct {
		started shellruntime.StartResult
		root    string
	}{
		{firstStart, first.Path}, {secondStart, second.Path},
	} {
		if tc.started.ID == "" || tc.started.ExecutionID == "" || tc.started.PID <= 0 || filepath.Clean(tc.started.CWD) != filepath.Clean(tc.root) {
			t.Fatalf("invalid managed host process start=%#v, root=%q", tc.started, tc.root)
		}
	}

	owners := map[string]string{firstStart.ID: first.ID, secondStart.ID: second.ID}
	completed := map[string]bool{}
	for len(completed) < 2 {
		select {
		case event, ok := <-sub.Events:
			if !ok {
				t.Fatal("terminal event subscription closed before managed processes completed")
			}
			if event.Status != shellruntime.ExecutionStatusSuccess || event.ExitCode == nil || *event.ExitCode != 0 {
				t.Fatalf("managed host process failed: %#v", event)
			}
			if expected, ok := owners[event.ProcessID]; !ok || event.WorkspaceID != expected {
				t.Fatalf("unexpected managed host process event: %#v", event)
			}
			if completed[event.ProcessID] {
				t.Fatalf("duplicate terminal event for %s", event.ProcessID)
			}
			completed[event.ProcessID] = true
		case <-time.After(10 * time.Second):
			t.Fatalf("host processes did not reach terminal state: completed=%v", completed)
		}
	}

	for _, tc := range []struct {
		ctx                            context.Context
		workspaceID, processID, marker string
	}{
		{firstCtx, first.ID, firstStart.ID, "managed-host-process-first"},
		{secondCtx, second.ID, secondStart.ID, "managed-host-process-second"},
	} {
		status := call(tc.ctx, "process_status", tc.workspaceID, nil).StructuredContent.(ProcessStatusResult)
		if len(status.Processes) != 1 || status.Processes[0].ID != tc.processID || status.Processes[0].Running || status.Processes[0].ExitCode == nil || *status.Processes[0].ExitCode != 0 {
			t.Fatalf("managed process namespace/status=%#v", status.Processes)
		}
		output := call(tc.ctx, "process_output", tc.workspaceID, map[string]any{"id": tc.processID}).StructuredContent.(shellruntime.OutputResult)
		if output.Running || output.ExitCode == nil || *output.ExitCode != 0 || !strings.Contains(output.Stdout, tc.marker) {
			t.Fatalf("managed host process output=%#v", output)
		}
	}

	for _, tc := range []struct {
		ctx                           context.Context
		workspaceID, foreignProcessID string
	}{
		{secondCtx, first.ID, firstStart.ID},
		{firstCtx, second.ID, secondStart.ID},
		{context.Background(), first.ID, firstStart.ID},
		{context.Background(), second.ID, secondStart.ID},
	} {
		status := call(tc.ctx, "process_status", tc.workspaceID, nil).StructuredContent.(ProcessStatusResult)
		if len(status.Processes) != 0 {
			t.Fatalf("foreign owner can see workspace process list: %#v", status.Processes)
		}
		result, err := server.Call(tc.ctx, "process_output", map[string]any{"workspace_id": tc.workspaceID, "id": tc.foreignProcessID})
		if err == nil && !result.IsError {
			t.Fatalf("foreign owner can read process output: %#v", result)
		}
	}
}
