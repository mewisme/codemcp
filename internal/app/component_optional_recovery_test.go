package app

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/runtime/statussync"
	"go.mewis.me/codemcp/internal/tools"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestOptionalRecoveryNeverInventsGlobalServiceRestart(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := config.Default()
	cfg.Telegram.Enabled = true
	cfg.Telegram.LogsMiniApp.Enabled = true
	cfg.Telemetry.Enabled = true
	a := &App{Config: config.NewRuntimeStore(cfg)}
	list, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []statussync.TargetID{
		"service:telemetry", "service:telegram-logs-mini-app", "service:telegram-topics",
		"service:agent-manager", "service:approval-manager", "service:execution-hub",
		"service:process-manager", "service:shell-sessions", "service:workspace-containers",
		"integration:codegraph", "integration:rtk", "integration:typesafe", "integration:chatgpt-web",
	} {
		component := catalogByID(t, list, id)
		if component.LegacyService != "" || component.State == ComponentSupported {
			t.Fatalf("optional owner %s was promoted to a restart service: %+v", id, component)
		}
		for _, action := range component.Actions {
			if action.Name == statussync.ActionRestart || action.Name == statussync.ActionReconnect ||
				(action.Supported && (!action.RequiresWorkspace || !action.RequiresResource)) {
				t.Fatalf("optional owner %s manufactured a global mutation: %+v", id, action)
			}
		}
	}
	if got := a.RestartableServices(); len(got) != 0 {
		t.Fatalf("optional catalog polluted legacy services: %v", got)
	}
	for _, bad := range []string{"telemetry", "telegram-logs-mini-app", "monitor", "node-repl", "integration:codegraph"} {
		if err := a.RestartService(context.Background(), bad); err == nil {
			t.Fatalf("invented service %s restarted", bad)
		}
	}
	for _, item := range list {
		if strings.Contains(string(item.ID), "monitor") && item.State == ComponentSupported {
			t.Fatalf("nonexistent independent monitor recovery was advertised: %+v", item)
		}
	}
}

func TestOptionalCodeGraphSyncIsBoundWorkspaceScopedRefreshOnly(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := config.Default()
	cfg.Integrations.CodeGraph.Enabled = true
	workspaceStorePath := t.TempDir() + "/workspaces.json"
	workspaces := workspace.NewManager(workspaceStorePath)
	a := &App{Config: config.NewRuntimeStore(cfg), Tools: &tools.Runtime{Workspaces: workspaces}, Operations: application.NewDispatcher()}
	first, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	unbound := catalogByID(t, first, "integration:codegraph")
	if unbound.State != ComponentInspectOnly || len(unbound.Actions) != 0 {
		t.Fatalf("unbound operation advertised: %+v", unbound)
	}
	var invoked bool
	if err := a.Operations.Register(capability.IntegrationCodeGraphWorkspaceSync, func(context.Context, any) (any, error) { invoked = true; return nil, nil }); err != nil {
		t.Fatal(err)
	}
	second, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	bound := catalogByID(t, second, "integration:codegraph")
	if bound.State != ComponentSupported || bound.LegacyService != "" || len(bound.Actions) != 1 {
		t.Fatalf("bound scoped refresh not represented: %+v", bound)
	}
	action := bound.Actions[0]
	if action.Name != statussync.ActionRefresh || action.Operation != capability.IntegrationCodeGraphWorkspaceSync || !action.Supported ||
		!action.RequiresWorkspace || !action.RequiresResource || action.Disruptive || action.MayLoseRuntimeState {
		t.Fatalf("workspace-only sync incorrectly modeled: %+v", action)
	}
	if invoked || len(a.RestartableServices()) != 0 {
		t.Fatal("passive catalog invoked CodeGraph or registered a restart alias")
	}
	for _, id := range []statussync.TargetID{"integration:rtk", "integration:typesafe"} {
		item := catalogByID(t, second, id)
		if len(item.Actions) != 0 || item.State == ComponentSupported {
			t.Fatalf("integration diagnostics were conflated with refresh/restart: %+v", item)
		}
	}
	encoded, err := json.Marshal(second)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), workspaceStorePath) {
		t.Fatal("private workspace registry path leaked to public catalog")
	}
	disabled := cfg
	disabled.Integrations.CodeGraph.Enabled = false
	if _, err := a.Config.Update(func(config.Config) (config.Config, error) { return disabled, nil }); err != nil {
		t.Fatal(err)
	}
	third, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	inactive := catalogByID(t, third, "integration:codegraph")
	if inactive.State != ComponentDisabled || len(inactive.Actions) != 0 {
		t.Fatalf("disabled CodeGraph still advertises mutation: %+v", inactive)
	}
}

func TestOptionalNodeREPLResetRemainsWorkspaceDomainOperation(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	workspaces := workspace.NewManager(t.TempDir() + "/workspaces.json")
	registry := tools.NewRegistry()
	a := &App{Tools: &tools.Runtime{Registry: registry, Workspaces: workspaces}}
	unbound, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range unbound {
		if item.ID == "service:node-repl" {
			t.Fatal("Node REPL catalog entry without live owner")
		}
	}
	tools.RegisterAdvancedTools(registry, workspaces)
	bound, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	node := catalogByID(t, bound, "service:node-repl")
	if node.State != ComponentInspectOnly || node.LegacyService != "" || len(node.Actions) != 1 || node.Actions[0].Name != statussync.ActionReset ||
		node.Actions[0].Supported || !node.Actions[0].RequiresWorkspace || !node.Actions[0].RequiresResource || !node.Actions[0].MayLoseRuntimeState {
		t.Fatalf("Node REPL reset promoted to a global service: %+v", node)
	}
	if len(a.RestartableServices()) != 0 {
		t.Fatal("Node REPL created a service restart alias")
	}
}

func TestOptionalTelemetryUsesEffectiveEnvironmentOverrideWithoutRestart(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	t.Setenv(config.TelemetryEnv, "false")
	cfg := config.Default()
	cfg.Telemetry.Enabled = true
	a := &App{Config: config.NewRuntimeStore(cfg)}
	list, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	telemetry := catalogByID(t, list, "service:telemetry")
	if telemetry.Enabled == nil || *telemetry.Enabled || telemetry.State != ComponentDisabled || len(telemetry.Actions) != 0 {
		t.Fatalf("effective telemetry disabled override ignored: %+v", telemetry)
	}
	t.Setenv(config.TelemetryEnv, "true")
	list, err = a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	telemetry = catalogByID(t, list, "service:telemetry")
	if telemetry.Enabled == nil || !*telemetry.Enabled || telemetry.State != ComponentInspectOnly || len(telemetry.Actions) != 0 {
		t.Fatalf("telemetry config reconciliation was falsely treated as restart: %+v", telemetry)
	}
}

func TestOptionalRecoveryStatusIsPassiveAndDoesNotGrantWorkspaceAgentsGlobalActions(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := config.Default()
	cfg.Integrations.CodeGraph.Enabled = true
	mgr := workspace.NewManager(t.TempDir() + "/workspaces.json")
	ws, err := mgr.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	invocations := 0
	if err := dispatcher.Register(capability.IntegrationCodeGraphWorkspaceSync, func(context.Context, any) (any, error) { invocations++; return nil, nil }); err != nil {
		t.Fatal(err)
	}
	a := &App{Config: config.NewRuntimeStore(cfg), Tools: &tools.Runtime{Workspaces: mgr, Registry: tools.NewRegistry()}, Operations: dispatcher}
	operator, err := statussync.NewScope(statussync.Grant{
		SubjectKind: statussync.SubjectRuntimeOperator, PrincipalID: "local_operator", RunID: "run_scoped", AllTargets: true, IncludeGlobal: true, WorkspaceIDs: []string{ws.ID},
	})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		targets, err := a.ReadComponentStatuses(operator, "run_scoped", "", []statussync.TargetID{"integration:codegraph", "service:telemetry", "workspace:" + statussync.TargetID(ws.ID)})
		if err != nil || len(targets) != 3 {
			t.Fatalf("read %d returned %d targets: %v", i, len(targets), err)
		}
		for _, status := range targets {
			if err := status.Validate(); err != nil {
				t.Fatalf("unsafe optional status %s: %v", status.ID, err)
			}
			if status.ID == "integration:codegraph" {
				if len(status.Actions) != 1 || status.Actions[0].Action != statussync.ActionRefresh || !status.Actions[0].Supported || status.Actions[0].Allowed {
					t.Fatalf("read-side catalog wrongly granted executable authority: %+v", status.Actions)
				}
			}
		}
	}
	if invocations != 0 {
		t.Fatal("status read executed workspace synchronization")
	}
	managed, err := statussync.NewScope(statussync.Grant{
		SubjectKind: statussync.SubjectManagedAgent, PrincipalID: "managed_client", RunID: "run_scoped", AgentID: "agent_a", ClaimGeneration: 1, ClaimActive: true,
		ClaimStillValid: func(string, uint64) bool { return true }, WorkspaceIDs: []string{ws.ID}, TargetIDs: []statussync.TargetID{"workspace:" + statussync.TargetID(ws.ID)},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.ReadComponentStatuses(managed, "run_scoped", "", []statussync.TargetID{"integration:codegraph"}); err == nil {
		t.Fatal("managed workspace claim gained global CodeGraph integration visibility")
	}
	if _, err := a.ReadComponentStatuses(operator, "run_other", "", []statussync.TargetID{"integration:codegraph"}); err == nil {
		t.Fatal("cross-runtime recovery catalog read accepted")
	}
	if invocations != 0 {
		t.Fatal("negative authorization triggered provider probe/refresh")
	}
}
