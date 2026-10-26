//go:build linux

package desktoptransport

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/integrations/codegraph"
	"go.mewis.me/codemcp/internal/projectcontext"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestDesktopProjectContextAndWorkspaceCodeGraphAuthenticatedLifecycle(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := config.Save(config.Default()); err != nil {
		t.Fatal(err)
	}
	manager := workspace.NewManager(filepath.Join(root, "workspaces.json"))
	workspaceRoot := t.TempDir()
	item, err := manager.Register(workspaceRoot)
	if err != nil {
		t.Fatal(err)
	}
	project := filepath.Join(workspaceRoot, "project")
	if err := os.MkdirAll(project, 0700); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(project, "main.go")
	if err := os.WriteFile(source, []byte("package main\n"), 0600); err != nil {
		t.Fatal(err)
	}
	executable := filepath.Join(t.TempDir(), "codegraph")
	script := "#!/bin/sh\ncase \"$1\" in\n  --version) printf 'codegraph 1.6.0\\n' ;;\n  init) mkdir -p \"$3/.codegraph\"; printf 'init\\n' >> \"$3/init-count\" ;;\n  sync) printf 'sync\\n' >> \"$2/.codegraph/sync-count\" ;;\n  *) exit 9 ;;\nesac\n"
	if err := os.WriteFile(executable, []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	cfg := config.Default()
	cfg.Integrations.CodeGraph.Enabled = true
	cfg.Integrations.CodeGraph.Path = executable
	dispatcher := application.NewDispatcher()
	if err := application.BindSystemOperations(dispatcher, application.SystemOperationServices{
		ProjectContext: application.NewApplicationProjectContextService(manager),
	}); err != nil {
		t.Fatal(err)
	}
	if err := application.BindCodeGraphOperations(dispatcher, &application.CodeGraphService{
		Workspaces: manager,
		LoadConfig: func() (config.Config, error) { return cfg, nil },
		Now:        func() time.Time { return time.Unix(200, 0) },
	}); err != nil {
		t.Fatal(err)
	}
	operations := []capability.ID{
		capability.ProjectContextRead,
		capability.IntegrationCodeGraphWorkspaceStatus,
		capability.IntegrationCodeGraphWorkspaceInit,
		capability.IntegrationCodeGraphWorkspaceSync,
	}
	for _, operation := range operations {
		spec, exists := capability.Lookup(operation)
		if !exists || !dispatcher.Bound(operation) || spec.Audience != capability.AudienceOperator ||
			spec.Authorization != capability.AuthorizationOperator {
			t.Fatalf("%s is not bound to canonical Go operator authorization", operation)
		}
		desktop, available := spec.Surface(capability.SurfaceDesktop)
		if !available || desktop.State == capability.SurfaceExempt {
			t.Fatalf("%s missing Desktop transport surface: %+v", operation, spec)
		}
		if requiresDesktopConfirmation(spec) != (operation == capability.IntegrationCodeGraphWorkspaceInit ||
			operation == capability.IntegrationCodeGraphWorkspaceSync) {
			t.Fatalf("%s confirmation policy drifted", operation)
		}
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	control, binding, _ := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	if conn, ok := control.(net.Conn); ok {
		_ = conn.SetDeadline(time.Now().Add(15 * time.Second))
	}
	current := registry.RuntimeBinding()
	if binding.RuntimeID != current.RuntimeID || binding.TargetID != current.TargetID ||
		binding.RunID != current.RunID || binding.SessionID == "" {
		t.Fatalf("authenticated session lost current target/run binding: %+v current=%+v", binding, current)
	}
	var sequence int
	call := func(operation capability.ID, input any, confirmed bool) desktopprotocol.Envelope {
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
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		response := frame.Envelope
		if response.Kind != desktopprotocol.KindResponse || response.RequestID != requestID ||
			response.RuntimeID != binding.RuntimeID || response.TargetID != binding.TargetID ||
			response.RunID != binding.RunID || response.SessionID != binding.SessionID {
			t.Fatalf("%s returned unbound response: %+v", operation, response)
		}
		return response
	}
	success := func(operation capability.ID, input any, confirmed bool, result any) {
		t.Helper()
		response := call(operation, input, confirmed)
		if response.Error != nil {
			t.Fatalf("%s failed: %+v", operation, response.Error)
		}
		if err := json.Unmarshal(response.Payload, result); err != nil {
			t.Fatalf("%s returned invalid typed Go projection: %v (%s)", operation, err, response.Payload)
		}
	}
	reject := func(operation capability.ID, input any, confirmed bool, code desktopprotocol.ErrorCode) {
		t.Helper()
		response := call(operation, input, confirmed)
		if response.Error == nil || response.Error.Code != code || (len(response.Payload) != 0 && string(response.Payload) != "null") {
			t.Fatalf("%s expected %s rejection, got error=%+v payload=%s", operation, code, response.Error, response.Payload)
		}
	}
	options := projectcontext.DefaultOptions()
	options.IncludeGit = false
	options.IncludeSkills = false
	options.IncludeMemory = false
	options.MaxInstructionBytes = 32768
	contextInput := application.ProjectContextInput{WorkspaceID: item.ID, Options: options}
	var preview projectcontext.Result
	success(capability.ProjectContextRead, contextInput, false, &preview)
	if preview.WorkspaceID != item.ID || preview.Summary.InstructionBytes == 0 {
		t.Fatalf("project.context.read lost workspace-scoped preview: %+v", preview.Summary)
	}
	reject(capability.ProjectContextRead, application.ProjectContextInput{Options: options}, false, desktopprotocol.ErrorInvalidArgument)
	reject(capability.ProjectContextRead, application.ProjectContextInput{WorkspaceID: "ws_missing", Options: options}, false, desktopprotocol.ErrorNotFound)
	escapedOptions := options
	escapedOptions.Path = "../../outside"
	reject(capability.ProjectContextRead, application.ProjectContextInput{WorkspaceID: item.ID, Options: escapedOptions}, false, desktopprotocol.ErrorInvalidArgument)

	input := application.CodeGraphWorkspaceInput{WorkspaceID: item.ID, Path: "project"}
	var initial codegraph.WorkspaceStatus
	success(capability.IntegrationCodeGraphWorkspaceStatus, input, false, &initial)
	if initial.WorkspaceID != item.ID || initial.ProjectPath != project || initial.IndexState != codegraph.IndexUnindexed {
		t.Fatalf("initial index status: %+v", initial)
	}
	reject(capability.IntegrationCodeGraphWorkspaceSync, input, false, desktopprotocol.ErrorInvalidArgument)
	reject(capability.IntegrationCodeGraphWorkspaceInit, input, false, desktopprotocol.ErrorInvalidArgument)
	if _, err := os.Stat(filepath.Join(project, ".codegraph")); !os.IsNotExist(err) {
		t.Fatalf("unconfirmed mutation reached executable: %v", err)
	}
	var initialized application.CodeGraphWorkspaceActionResult
	success(capability.IntegrationCodeGraphWorkspaceInit, input, true, &initialized)
	if initialized.Skipped || initialized.Status.IndexState != codegraph.IndexIndexed ||
		initialized.Status.Freshness != codegraph.FreshnessFresh || initialized.Status.WorkspaceID != item.ID {
		t.Fatalf("init did not persist Go-owned index: %+v", initialized)
	}
	var repeated application.CodeGraphWorkspaceActionResult
	success(capability.IntegrationCodeGraphWorkspaceInit, input, true, &repeated)
	if !repeated.Skipped {
		t.Fatalf("repeated init was not idempotent: %+v", repeated)
	}
	var currentStatus codegraph.WorkspaceStatus
	success(capability.IntegrationCodeGraphWorkspaceStatus, input, false, &currentStatus)
	if currentStatus.Freshness != codegraph.FreshnessFresh || currentStatus.IndexState != codegraph.IndexIndexed {
		t.Fatalf("persisted index unreadable: %+v", currentStatus)
	}
	if err := os.WriteFile(source, []byte("package main\nvar changed = true\n"), 0600); err != nil {
		t.Fatal(err)
	}
	var dirty codegraph.WorkspaceStatus
	success(capability.IntegrationCodeGraphWorkspaceStatus, input, false, &dirty)
	if dirty.Freshness != codegraph.FreshnessDirty || dirty.DirtyReason != "source_changed" {
		t.Fatalf("source modification was not detected: %+v", dirty)
	}
	reject(capability.IntegrationCodeGraphWorkspaceSync, input, false, desktopprotocol.ErrorInvalidArgument)
	var synced application.CodeGraphWorkspaceActionResult
	success(capability.IntegrationCodeGraphWorkspaceSync, input, true, &synced)
	if synced.Skipped || synced.Status.Freshness != codegraph.FreshnessFresh || synced.Status.LastSyncedAt == "" {
		t.Fatalf("sync did not refresh Go-owned index: %+v", synced)
	}
	success(capability.IntegrationCodeGraphWorkspaceSync, input, true, &repeated)
	if !repeated.Skipped {
		t.Fatalf("repeated sync was not idempotent: %+v", repeated)
	}
	initCount, err := os.ReadFile(filepath.Join(project, "init-count"))
	if err != nil || strings.Count(string(initCount), "init") != 1 {
		t.Fatalf("offline executable init count=%q err=%v", initCount, err)
	}
	syncCount, err := os.ReadFile(filepath.Join(project, ".codegraph", "sync-count"))
	if err != nil || strings.Count(string(syncCount), "sync") != 1 {
		t.Fatalf("offline executable sync count=%q err=%v", syncCount, err)
	}
	for _, operation := range operations[1:] {
		reject(operation, application.CodeGraphWorkspaceInput{}, true, desktopprotocol.ErrorInternal)
		reject(operation, application.CodeGraphWorkspaceInput{WorkspaceID: "ws_missing"}, true, desktopprotocol.ErrorInternal)
		reject(operation, application.CodeGraphWorkspaceInput{WorkspaceID: item.ID, Path: "../../outside"}, true, desktopprotocol.ErrorInternal)
	}
	stale := desktopprotocol.Envelope{
		Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
		RuntimeID: binding.RuntimeID, RunID: desktopprotocol.RunID("run_ffffffffffffffff"),
		TargetID: binding.TargetID, SessionID: binding.SessionID,
		RequestID: desktopprotocol.RequestID("req_ffffffffffffffff"),
		Name:      string(capability.IntegrationCodeGraphWorkspaceSync),
		Payload:   mustJSON(t, InvokePayload{Input: mustJSON(t, input), Confirmed: true}),
	}
	if err := writeWireFrame(control, wireFrame{Envelope: stale}); err != nil {
		t.Fatal(err)
	}
	if conn, ok := control.(net.Conn); ok {
		_ = conn.SetReadDeadline(time.Now().Add(time.Second))
	}
	frame, err := readWireFrame(control)
	if err == nil && frame.Envelope.Error == nil {
		t.Fatalf("stale run executed CodeGraph sync: %+v", frame.Envelope)
	}
	if err != nil && err != io.EOF && !strings.Contains(err.Error(), "closed") {
		t.Logf("stale run terminated transport: %v", err)
	}
	finalCount, err := os.ReadFile(filepath.Join(project, ".codegraph", "sync-count"))
	if err != nil || string(finalCount) != string(syncCount) {
		t.Fatalf("stale request changed index: count=%q err=%v", finalCount, err)
	}
}
