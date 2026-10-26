package tools_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/approval"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	mcpconfigwire "go.mewis.me/codemcp/internal/mcpconfig/wire"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/tools"
)

type realConfigSetProvider struct {
	inner   *application.MCPConfigReadService
	applies atomic.Int32
}

func (provider *realConfigSetProvider) BindSetApproval(ctx context.Context, arguments map[string]any) (mcpconfigwire.SetApprovalBinding, mcpconfigwire.ErrorCode) {
	return provider.inner.BindSetApproval(ctx, arguments)
}

func (provider *realConfigSetProvider) ApplySet(ctx context.Context, arguments map[string]any, binding mcpconfigwire.SetApprovalBinding) (mcpconfigwire.MutationResult, *mcpconfigwire.MutationError) {
	provider.applies.Add(1)
	return provider.inner.ApplySet(ctx, arguments, binding)
}

type realConfigSetHarness struct {
	runtime     *tools.Runtime
	provider    *realConfigSetProvider
	root        string
	workspaceID string
}

func newRealConfigSetHarness(t *testing.T) realConfigSetHarness {
	t.Helper()
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	previous := configformat.RootPath()
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath(previous) })
	cfg := config.Default()
	cfg.Tunnel.Enabled = false
	cfg.HTTP.MCP.Auth.TokenHash = "mcp-configured-hash"
	cfg.Permissions.MCPConfigWrite = true
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	runtime := tools.NewRuntime()
	provider := &realConfigSetProvider{inner: application.NewMCPConfigReadService()}
	runtime.SetConfigSetApprovalProvider(provider)
	runtime.SetConfigSetApplyProvider(provider)
	workspace, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return realConfigSetHarness{runtime: runtime, provider: provider, root: root, workspaceID: workspace.ID}
}

func approveAndRetryConfigSet(t *testing.T, harness realConfigSetHarness, caller string, args map[string]any) tools.Result {
	t.Helper()
	first, err := harness.runtime.Call(configApprovalContext(caller, caller+"-initial"), mcpconfigwire.SetToolName, args)
	if err != nil || !first.IsError {
		t.Fatalf("initial result=%#v err=%v", first, err)
	}
	if harness.provider.applies.Load() != 0 {
		t.Fatalf("config_set applied before approval: %d", harness.provider.applies.Load())
	}
	request, created, err := harness.runtime.Approvals.CreateRequestWithTitle(challengeID(t, first), caller, harness.workspaceID, "Update CodeMCP settings")
	if err != nil || !created {
		t.Fatalf("approval request=%#v created=%t err=%v", request, created, err)
	}
	if _, err := harness.runtime.Approvals.Approve(request.ID, "reviewer", "reviewed"); err != nil {
		t.Fatal(err)
	}
	retry, err := harness.runtime.Call(configApprovalContext(caller, caller+"-retry"), mcpconfigwire.SetToolName, args)
	if err != nil {
		t.Fatal(err)
	}
	return retry
}

func writeConfigSetRuntimeState(t *testing.T, root string, state runtimecontrol.State) {
	t.Helper()
	data, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, runtimecontrol.FileName), data, 0600); err != nil {
		t.Fatal(err)
	}
}

func TestConfigSetApprovedStaticBatchAppliesOnceAndReloadsOnce(t *testing.T) {
	harness := newRealConfigSetHarness(t)
	var reloads atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/reload" || r.Header.Get("Authorization") != "Bearer token" {
			t.Fatalf("reload request=%s %s auth=%q", r.Method, r.URL.Path, r.Header.Get("Authorization"))
		}
		reloads.Add(1)
		_ = json.NewEncoder(w).Encode(runtimecontrol.ReloadResult{PID: os.Getpid(), ServerEnabled: true, ServerPort: 40123})
	}))
	defer server.Close()
	writeConfigSetRuntimeState(t, harness.root, runtimecontrol.State{
		PID: os.Getpid(), Address: strings.TrimPrefix(server.URL, "http://"), Token: "token", ConfigRoot: harness.root,
	})

	args := configSetArgs(harness.workspaceID,
		mcpconfigwire.Change{Key: "transports.http.mcp.port", Value: "40123"},
		mcpconfigwire.Change{Key: "agent.max_parallel", Value: "6"},
	)
	before, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	first, err := harness.runtime.Call(configApprovalContext("static-batch", "static-initial"), mcpconfigwire.SetToolName, args)
	if err != nil || !first.IsError {
		t.Fatalf("pre-approval=%#v err=%v", first, err)
	}
	unchanged, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if unchanged.HTTP.MCP.Port != before.HTTP.MCP.Port || reloads.Load() != 0 || harness.provider.applies.Load() != 0 {
		t.Fatalf("mutation happened before approval: cfg=%#v reloads=%d applies=%d", unchanged, reloads.Load(), harness.provider.applies.Load())
	}
	request, created, err := harness.runtime.Approvals.CreateRequestWithTitle(challengeID(t, first), "static-batch", harness.workspaceID, "Update ports")
	if err != nil || !created {
		t.Fatalf("request=%#v created=%t err=%v", request, created, err)
	}
	if _, err := harness.runtime.Approvals.Approve(request.ID, "reviewer", ""); err != nil {
		t.Fatal(err)
	}
	retry, err := harness.runtime.Call(configApprovalContext("static-batch", "static-retry"), mcpconfigwire.SetToolName, args)
	if err != nil || retry.IsError {
		t.Fatalf("approved retry=%#v err=%v", retry, err)
	}
	result, ok := retry.StructuredContent.(mcpconfigwire.MutationResult)
	if !ok {
		t.Fatalf("structured result=%T %#v", retry.StructuredContent, retry.StructuredContent)
	}
	if harness.provider.applies.Load() != 1 || reloads.Load() != 1 || result.State != mcpconfigwire.MutationRuntimeSynced ||
		result.RuntimeSync != mcpconfigwire.RuntimeSyncCurrent || !result.RuntimeReloaded || !result.Changed || result.ChangeCount != 2 {
		t.Fatalf("result=%#v applies=%d reloads=%d", result, harness.provider.applies.Load(), reloads.Load())
	}
	if !reflect.DeepEqual(result.Keys, []string{"transports.http.mcp.port", "agent.max_parallel"}) ||
		len(result.Outcomes) != 2 || !result.Outcomes[0].Changed || !result.Outcomes[1].Changed {
		t.Fatalf("safe outcomes=%#v", result)
	}
	loaded, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if loaded.HTTP.MCP.Port != 40123 {
		t.Fatalf("approved values not persisted: %#v", loaded)
	}
	data, _ := json.Marshal(retry)
	if strings.Contains(string(data), "40123") || strings.Contains(string(data), "40124") {
		t.Fatalf("config_set result leaked values: %s", data)
	}
}

func TestConfigSetNoOpStillRequiresApprovalAndDoesNotReload(t *testing.T) {
	harness := newRealConfigSetHarness(t)
	var reloads atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		reloads.Add(1)
		_ = json.NewEncoder(w).Encode(runtimecontrol.ReloadResult{PID: os.Getpid()})
	}))
	defer server.Close()
	writeConfigSetRuntimeState(t, harness.root, runtimecontrol.State{
		PID: os.Getpid(), Address: strings.TrimPrefix(server.URL, "http://"), Token: "token", ConfigRoot: harness.root,
	})
	args := configSetArgs(harness.workspaceID, mcpconfigwire.Change{Key: "notifications.approval.enabled", Value: "true"})
	result := approveAndRetryConfigSet(t, harness, "noop", args)
	if result.IsError {
		t.Fatalf("no-op result=%#v", result)
	}
	mutation, ok := result.StructuredContent.(mcpconfigwire.MutationResult)
	if !ok || mutation.State != mcpconfigwire.MutationUnchanged || mutation.RuntimeSync != mcpconfigwire.RuntimeSyncCurrent ||
		mutation.Changed || mutation.RuntimeReloaded || reloads.Load() != 0 || harness.provider.applies.Load() != 1 {
		t.Fatalf("no-op mutation=%#v applies=%d reloads=%d", mutation, harness.provider.applies.Load(), reloads.Load())
	}
	if len(mutation.Outcomes) != 1 || mutation.Outcomes[0].Changed {
		t.Fatalf("no-op outcome=%#v", mutation.Outcomes)
	}
}

func TestConfigSetStoppedRuntimePersistsWithoutReload(t *testing.T) {
	harness := newRealConfigSetHarness(t)
	args := configSetArgs(harness.workspaceID,
		mcpconfigwire.Change{Key: "transports.http.mcp.port", Value: "40123"},
		mcpconfigwire.Change{Key: "agent.max_parallel", Value: "6"},
	)
	result := approveAndRetryConfigSet(t, harness, "stopped", args)
	if result.IsError {
		t.Fatalf("stopped result=%#v", result)
	}
	mutation, ok := result.StructuredContent.(mcpconfigwire.MutationResult)
	if !ok || mutation.State != mcpconfigwire.MutationPersisted || mutation.RuntimeSync != mcpconfigwire.RuntimeSyncPersisted ||
		!mutation.Changed || mutation.RuntimeReloaded || harness.provider.applies.Load() != 1 {
		t.Fatalf("stopped mutation=%#v applies=%d", mutation, harness.provider.applies.Load())
	}
	loaded, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if loaded.HTTP.MCP.Port != 40123 {
		t.Fatalf("stopped mutation not persisted: %#v", loaded)
	}
}

func TestConfigSetInvalidBatchIsRejectedBeforeApproval(t *testing.T) {
	harness := newRealConfigSetHarness(t)
	before, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	for _, args := range []map[string]any{
		configSetArgs(harness.workspaceID, mcpconfigwire.Change{Key: "transports.http.mcp.port", Value: "not-a-port"}),
		configSetArgs(harness.workspaceID,
			mcpconfigwire.Change{Key: "transports.http.mcp.enabled", Value: "true"},
			mcpconfigwire.Change{Key: "transports.http.mcp.auth.enabled", Value: "false"},
		),
	} {
		result, err := harness.runtime.Call(configApprovalContext("invalid", "invalid-request"), mcpconfigwire.SetToolName, args)
		if err != nil || !result.IsError || harness.provider.applies.Load() != 0 {
			t.Fatalf("invalid result=%#v err=%v applies=%d", result, err, harness.provider.applies.Load())
		}
		data, _ := json.Marshal(result)
		if !strings.Contains(string(data), string(mcpconfigwire.ErrorInvalidRequest)) {
			t.Fatalf("invalid batch code missing: %s", data)
		}
		if requests := harness.runtime.Approvals.List(approval.Filter{}); len(requests) != 0 {
			t.Fatalf("invalid batch created approval state: %#v", requests)
		}
	}
	after, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if after.HTTP.MCP.Port != before.HTTP.MCP.Port {
		t.Fatalf("invalid batch changed config: before=%#v after=%#v", before, after)
	}
}

func TestConfigSetDefaultEligibilityCannotBypassProtectedSettings(t *testing.T) {
	harness := newRealConfigSetHarness(t)
	for _, test := range []struct {
		name string
		key  string
		code mcpconfigwire.ErrorCode
	}{
		{name: "managed-secret", key: "transports.openai.api_key", code: mcpconfigwire.ErrorSecretWriteForbidden},
		{name: "generated-secret", key: "transports.http.mcp.auth.token", code: mcpconfigwire.ErrorSecretWriteForbidden},
		{name: "authorization-derived", key: "telegram.allowed_user_ids", code: mcpconfigwire.ErrorUnsupportedSetting},
		{name: "privacy-control", key: "telemetry.enabled", code: mcpconfigwire.ErrorUnsupportedSetting},
	} {
		t.Run(test.name, func(t *testing.T) {
			args := configSetArgs(harness.workspaceID, mcpconfigwire.Change{Key: test.key, Value: "unsafe"})
			result, err := harness.runtime.Call(configApprovalContext("protected-"+test.name, "protected-request"), mcpconfigwire.SetToolName, args)
			if err != nil || !result.IsError || harness.provider.applies.Load() != 0 {
				t.Fatalf("protected setting result=%#v err=%v applies=%d", result, err, harness.provider.applies.Load())
			}
			data, err := json.Marshal(result)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(data), string(test.code)) || strings.Contains(string(data), "approval_required") {
				t.Fatalf("protected setting code=%s result=%s", test.code, data)
			}
			if requests := harness.runtime.Approvals.List(approval.Filter{}); len(requests) != 0 {
				t.Fatalf("protected setting created approval state: %#v", requests)
			}
		})
	}
}

func TestConfigSetClaimedApprovalSurvivesDisablingHTTPListener(t *testing.T) {
	harness := newRealConfigSetHarness(t)
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	cfg.Tunnel.Enabled = true
	cfg.Tunnel.ID = "tunnel_test"
	cfg.Tunnel.APIKey = "runtime-secret"
	cfg.HTTP.MCP.Enabled = true
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}
	var reloads atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		reloads.Add(1)
		_ = json.NewEncoder(w).Encode(runtimecontrol.ReloadResult{PID: os.Getpid(), ServerEnabled: false})
	}))
	defer server.Close()
	writeConfigSetRuntimeState(t, harness.root, runtimecontrol.State{
		PID: os.Getpid(), Address: strings.TrimPrefix(server.URL, "http://"), Token: "token", ConfigRoot: harness.root,
	})
	args := configSetArgs(harness.workspaceID, mcpconfigwire.Change{Key: "transports.http.mcp.enabled", Value: "false"})
	result := approveAndRetryConfigSet(t, harness, "disable-listener", args)
	if result.IsError {
		t.Fatalf("disable listener result=%#v", result)
	}
	mutation, ok := result.StructuredContent.(mcpconfigwire.MutationResult)
	if !ok || mutation.State != mcpconfigwire.MutationRuntimeSynced || !mutation.RuntimeReloaded ||
		harness.provider.applies.Load() != 1 || reloads.Load() != 1 {
		t.Fatalf("disable listener mutation=%#v applies=%d reloads=%d", mutation, harness.provider.applies.Load(), reloads.Load())
	}
	loaded, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if loaded.HTTP.MCP.Enabled {
		t.Fatalf("server listener remained enabled: %#v", loaded.HTTP.MCP)
	}
}

func TestConfigSetReloadFailureRequiresReconciliationWithoutLosingPersistedConfig(t *testing.T) {
	harness := newRealConfigSetHarness(t)
	before, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	var reloads atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		reloads.Add(1)
		http.Error(w, "reload failed", http.StatusInternalServerError)
	}))
	defer server.Close()
	writeConfigSetRuntimeState(t, harness.root, runtimecontrol.State{
		PID: os.Getpid(), Address: strings.TrimPrefix(server.URL, "http://"), Token: "token", ConfigRoot: harness.root,
	})
	args := configSetArgs(harness.workspaceID,
		mcpconfigwire.Change{Key: "transports.http.mcp.port", Value: "40123"},
		mcpconfigwire.Change{Key: "agent.max_parallel", Value: "6"},
	)
	result := approveAndRetryConfigSet(t, harness, "rollback", args)
	if !result.IsError {
		t.Fatalf("reload failure unexpectedly succeeded: %#v", result)
	}
	mutation, ok := result.StructuredContent.(mcpconfigwire.MutationError)
	if !ok || mutation.Code != mcpconfigwire.ErrorReconciliationNeeded || mutation.State != mcpconfigwire.MutationReconciliationRequired ||
		mutation.RuntimeSync != mcpconfigwire.RuntimeSyncPending || mutation.RuntimeReloaded ||
		harness.provider.applies.Load() != 1 || reloads.Load() != 1 {
		t.Fatalf("reconciliation mutation=%#v applies=%d reloads=%d", mutation, harness.provider.applies.Load(), reloads.Load())
	}
	after, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if after.HTTP.MCP.Port != 40123 || after.Agent.MaxParallel != 6 || after.HTTP.MCP.Port == before.HTTP.MCP.Port {
		t.Fatalf("reload failure lost persisted config: before=%#v after=%#v", before, after)
	}
	data, _ := json.Marshal(result)
	if strings.Contains(string(data), "40123") || strings.Contains(string(data), "40124") || strings.Contains(string(data), "reload failed") {
		t.Fatalf("reload failure leaked values/details: %s", data)
	}
}

func TestConfigSetFailedReloadPreservesConcurrentConfigWriter(t *testing.T) {
	harness := newRealConfigSetHarness(t)
	var reloads atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		reloads.Add(1)
		current, err := config.Load()
		if err != nil {
			t.Errorf("load concurrent config: %v", err)
			http.Error(w, "load failed", http.StatusInternalServerError)
			return
		}
		current.HTTP.MCP.Port = 40125
		current.Integrations.CodeGraph.Enabled = !current.Integrations.CodeGraph.Enabled
		if err := config.Save(current); err != nil {
			t.Errorf("save concurrent config: %v", err)
		}
		http.Error(w, "reload failed", http.StatusInternalServerError)
	}))
	defer server.Close()
	writeConfigSetRuntimeState(t, harness.root, runtimecontrol.State{
		PID: os.Getpid(), Address: strings.TrimPrefix(server.URL, "http://"), Token: "token", ConfigRoot: harness.root,
	})
	before, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	result := approveAndRetryConfigSet(t, harness, "concurrent-reload", configSetArgs(harness.workspaceID,
		mcpconfigwire.Change{Key: "transports.http.mcp.port", Value: "40123"},
		mcpconfigwire.Change{Key: "agent.max_parallel", Value: "6"},
	))
	if !result.IsError {
		t.Fatalf("failed reload returned success: %#v", result)
	}
	mutation, ok := result.StructuredContent.(mcpconfigwire.MutationError)
	if !ok || mutation.Code != mcpconfigwire.ErrorReconciliationNeeded || mutation.State != mcpconfigwire.MutationReconciliationRequired ||
		mutation.RuntimeSync != mcpconfigwire.RuntimeSyncPending || mutation.RuntimeReloaded || reloads.Load() != 1 {
		t.Fatalf("failure receipt=%#v reloads=%d", result.StructuredContent, reloads.Load())
	}
	actual, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if actual.HTTP.MCP.Port != 40125 || actual.Agent.MaxParallel != 6 ||
		actual.Integrations.CodeGraph.Enabled == before.Integrations.CodeGraph.Enabled {
		t.Fatalf("concurrent persisted changes were lost: actual=%+v before=%+v", actual, before)
	}
}
