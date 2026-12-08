package desktoptransport

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/logger"
	runtimeevent "go.mewis.me/codemcp/internal/runtime/event"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestDesktopProcessClearRemovesOnlyConfirmedFinishedOwnWorkspaceProcesses(t *testing.T) {
	if os.PathSeparator != '\\' && os.Getenv("SHELL") == "" {
		t.Setenv("SHELL", "/bin/sh")
	}
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	workspaces := workspace.NewManager(filepath.Join(root, "workspaces.json"))
	owned, err := workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	foreign, err := workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	processes := shellruntime.NewProcessManager(workspaces, shellruntime.NewManager(workspaces, filepath.Join(root, "shell-state")))
	dispatcher := application.NewDispatcher()
	if err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{Processes: processes}); err != nil {
		t.Fatal(err)
	}
	call := func(id capability.ID, input any, confirmed bool) (any, error) {
		return dispatchDesktopOperation(t.Context(), dispatcher, string(id), mustJSON(t, InvokePayload{Input: mustJSON(t, input), Confirmed: confirmed}))
	}

	running, err := processes.Start(t.Context(), owned.ID, "sleep 30")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _, _ = processes.Stop(owned.ID, running.ID, true) }()
	finished, err := processes.Start(t.Context(), owned.ID, "printf cleared-process")
	if err != nil {
		t.Fatal(err)
	}
	waitProcessFinished := func(id string) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			status, statusErr := processes.Status(owned.ID, id)
			if statusErr != nil {
				t.Fatal(statusErr)
			}
			if len(status) == 1 && !status[0].Running {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatalf("process %s did not finish", id)
	}
	waitProcessFinished(finished.ID)

	target := map[string]any{"workspace_id": owned.ID, "id": finished.ID}
	if _, err := call(capability.ProcessClear, target, false); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("unconfirmed process.clear: %v", err)
	}
	if status, _ := processes.Status(owned.ID, finished.ID); len(status) != 1 {
		t.Fatal("unconfirmed process.clear removed the process")
	}
	if _, err := call(capability.ProcessClear, map[string]any{"workspace_id": foreign.ID, "id": finished.ID}, true); err == nil {
		t.Fatal("process.clear accepted a process from another workspace")
	}
	if status, _ := processes.Status(owned.ID, finished.ID); len(status) != 1 {
		t.Fatal("foreign process.clear removed the owned process")
	}
	if _, err := call(capability.ProcessClear, map[string]any{"workspace_id": owned.ID, "id": running.ID}, true); err == nil {
		t.Fatal("process.clear removed a running process")
	}
	if status, _ := processes.Status(owned.ID, running.ID); len(status) != 1 || !status[0].Running {
		t.Fatalf("running process was disturbed: %#v", status)
	}
	value, err := call(capability.ProcessClear, target, true)
	if err != nil {
		t.Fatalf("confirmed process.clear: %v", err)
	}
	if result, ok := value.(application.ProcessClearResult); !ok || !result.Deleted {
		t.Fatalf("process.clear receipt=%#v", value)
	}
	if status, err := processes.Status(owned.ID, finished.ID); err != nil || len(status) != 0 {
		t.Fatalf("finished process remained after verified removal: %#v err=%v", status, err)
	}
	if _, err := call(capability.ProcessClear, target, true); err == nil {
		t.Fatal("clearing an already removed process succeeded")
	}
}

func TestDesktopLogsClearRequiresConfirmationAndReturnsSanitizedPathMetadata(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	journal, err := runtimeevent.NewJournal(config.RootPath(), runtimeevent.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if err := journal.Append(runtimeevent.Event{Sequence: 1, Time: time.Now().UTC(), RunID: "run_logs", Level: "info", Kind: "info", Name: "desktop.logs.fixture", Message: "journal entry"}); err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{}); err != nil {
		t.Fatal(err)
	}
	call := func(id capability.ID, confirmed bool) (any, error) {
		return dispatchDesktopOperation(t.Context(), dispatcher, string(id), mustJSON(t, InvokePayload{Input: json.RawMessage(`{}`), Confirmed: confirmed}))
	}
	info, err := call(capability.LogsPath, false)
	if err != nil {
		t.Fatal(err)
	}
	before, ok := info.(application.LogsInfo)
	if !ok || before.Path == "" || before.Files < 1 || before.Bytes <= 0 {
		t.Fatalf("logs.path metadata=%#v", info)
	}
	encoded, _ := json.Marshal(info)
	if !strings.Contains(string(encoded), `"path":`) || !strings.Contains(string(encoded), `"files":`) || !strings.Contains(string(encoded), `"bytes":`) {
		t.Fatalf("logs.path JSON keys must match the typed Desktop client: %s", encoded)
	}
	if strings.Contains(string(encoded), "journal entry") {
		t.Fatalf("logs.path exposed journal content: %s", encoded)
	}
	if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(capability.LogsPath), mustJSON(t, InvokePayload{Input: json.RawMessage(`{"path":"../escape"}`)})); err == nil {
		t.Fatal("logs.path accepted caller-supplied path input")
	}
	if _, err := call(capability.LogsClear, false); application.ErrorCodeOf(err) != application.ErrorInvalidArgument {
		t.Fatalf("unconfirmed logs.clear: %v", err)
	}
	if page, _ := journal.QueryBefore(runtimeevent.Query{}, logger.VisibilityDebug, nil, 5); len(page.Events) != 1 {
		t.Fatalf("unconfirmed logs.clear changed the journal: %#v", page)
	}
	cleared, err := call(capability.LogsClear, true)
	if err != nil {
		t.Fatalf("confirmed logs.clear: %v", err)
	}
	after, ok := cleared.(application.LogsInfo)
	if !ok || after.Path != before.Path || after.Bytes >= before.Bytes {
		t.Fatalf("logs.clear receipt=%#v before=%#v", cleared, before)
	}
}

func TestDesktopExecutionQueriesUseExactWorkspaceIdentityAndGoTruncation(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	hub := shellruntime.NewExecutionHub()
	defer hub.Close()
	dispatcher := application.NewDispatcher()
	if err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{Executions: hub}); err != nil {
		t.Fatal(err)
	}
	call := func(id capability.ID, input any) (any, error) {
		return dispatchDesktopOperation(t.Context(), dispatcher, string(id), mustJSON(t, InvokePayload{Input: mustJSON(t, input)}))
	}
	var ids []string
	for index := range 4 {
		run, err := hub.Begin(shellruntime.ExecutionInput{WorkspaceID: "ws_owned", Tool: "run_command", Command: strings.Repeat("c", index+1)})
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, run.ID())
		if err := run.Finish(shellruntime.ExecutionStatusSuccess, nil, false); err != nil {
			t.Fatal(err)
		}
	}
	foreignRun, err := hub.Begin(shellruntime.ExecutionInput{WorkspaceID: "ws_foreign", Tool: "run_command", Command: "foreign"})
	if err != nil {
		t.Fatal(err)
	}

	list, err := call(capability.ExecutionList, map[string]any{"workspace_id": "ws_owned", "limit": 2})
	if err != nil {
		t.Fatal(err)
	}
	if values, ok := list.([]shellruntime.ExecutionInfo); !ok || len(values) != 2 {
		t.Fatalf("execution.list was not truncated by Go: %#v", list)
	}
	feed, err := call(capability.ExecutionFeed, map[string]any{"workspace_id": "ws_owned", "limit": 2})
	if err != nil {
		t.Fatal(err)
	}
	snapshot, ok := feed.(shellruntime.ExecutionFeedSnapshot)
	if !ok || len(snapshot.Executions) > 2 || len(snapshot.Events) > 2 {
		t.Fatalf("execution.feed was not truncated by Go: %#v", feed)
	}
	for _, event := range snapshot.Events {
		if event.WorkspaceID != "ws_owned" {
			t.Fatalf("execution.feed leaked another workspace: %#v", event)
		}
	}
	if _, err := call(capability.ExecutionList, map[string]any{"workspace_id": "ws_owned", "limit": 501}); err == nil {
		t.Fatal("execution.list accepted an unbounded limit")
	}
	if _, err := call(capability.ExecutionList, map[string]any{"limit": 2}); err == nil {
		t.Fatal("execution.list ran without an explicit workspace")
	}
	if _, err := call(capability.ExecutionView, map[string]any{"workspace_id": "ws_owned", "execution_id": ids[0]}); err != nil {
		t.Fatalf("exact execution.view: %v", err)
	}
	if _, err := call(capability.ExecutionView, map[string]any{"workspace_id": "ws_owned", "execution_id": foreignRun.ID()}); err == nil {
		t.Fatal("execution.view returned an execution owned by another workspace")
	}
	if _, err := call(capability.ExecutionView, map[string]any{"workspace_id": "ws_owned"}); err == nil {
		t.Fatal("execution.view accepted a missing execution identity")
	}
}
