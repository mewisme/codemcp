package app

import (
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/runtime/statussync"
	"go.mewis.me/codemcp/internal/tools"
	"go.mewis.me/codemcp/internal/tunnel"
	"go.mewis.me/codemcp/internal/upstream"
	"go.mewis.me/codemcp/internal/workspace"
)

func catalogByID(t *testing.T, descriptors []ComponentDescriptor, id statussync.TargetID) ComponentDescriptor {
	t.Helper()
	for _, descriptor := range descriptors {
		if descriptor.ID == id {
			return descriptor
		}
	}
	t.Fatalf("missing catalog component %q", id)
	return ComponentDescriptor{}
}

func TestIntegrationCatalogProjectsConfigurationWithoutInventingAvailability(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := config.Default()
	cfg.Integrations.RTK.Enabled = true
	cfg.Integrations.RTK.Path = "/path/not/probed/rtk"
	cfg.Integrations.CodeGraph.Enabled = true
	cfg.Integrations.CodeGraph.Path = ""
	cfg.Integrations.TypeSafe.Enabled = true
	a := &App{Config: config.NewRuntimeStore(cfg)}
	descriptors, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	rtk := catalogByID(t, descriptors, "integration:rtk")
	codegraph := catalogByID(t, descriptors, "integration:codegraph")
	typesafe := catalogByID(t, descriptors, "integration:typesafe")
	if rtk.Configured == nil || !*rtk.Configured || rtk.State != ComponentInspectOnly {
		t.Fatalf("RTK path presence is only configuration evidence: %+v", rtk)
	}
	projected, err := componentStatus(rtk, ownerObservation{}, time.Now())
	if err != nil || projected.Ready || projected.Health == statussync.HealthHealthy || projected.Phase == statussync.PhaseReady {
		t.Fatalf("configured RTK path fabricated executable health: %+v, %v", projected, err)
	}
	encoded, err := json.Marshal(projected)
	if err != nil || strings.Contains(string(encoded), "/path/not/probed/rtk") {
		t.Fatalf("integration status exposed raw executable configuration: %s, %v", encoded, err)
	}
	if codegraph.Configured == nil || *codegraph.Configured || codegraph.State != ComponentInspectOnly {
		t.Fatalf("CodeGraph absent path should not imply executable availability: %+v", codegraph)
	}
	if typesafe.Configured != nil || typesafe.State != ComponentInspectOnly {
		t.Fatalf("TypeSafe credential readiness cannot be inferred from config: %+v", typesafe)
	}
	for _, id := range []statussync.TargetID{"integration:ponytail", "integration:caveman", "integration:fanout", "integration:cf-tunnel"} {
		item := catalogByID(t, descriptors, id)
		if item.Configured != nil || item.State == ComponentSupported {
			t.Fatalf("passive inspection fabricated availability for %s: %+v", id, item)
		}
	}
}

func TestComponentCatalogExtendsLegacyServiceOwnersWithoutNewRestartAuthority(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := config.Default()
	cfg.Telegram.Enabled = false
	cfg.Tunnel.Enabled = false
	cfg.Integrations.ChatGPTWeb.Enabled = false
	client := &restartUpstreamClient{}
	manager := upstream.NewManagerWithClient(nil, client)
	for _, server := range []upstream.Server{
		{ID: "alpha:beta", Transport: "stdio", Command: "echo", Enabled: true},
		{ID: "disabled", Transport: "stdio", Command: "echo", Enabled: false},
	} {
		if err := manager.Add(server); err != nil {
			t.Fatal(err)
		}
	}
	a := &App{Config: config.NewRuntimeStore(cfg), Tunnel: tunnel.NewConfigured(tunnel.Config{}, nil), Upstream: manager}
	old := a.RestartableServices()
	if !slices.Equal(old, []string{"tunnel", "upstream:alpha:beta"}) {
		t.Fatalf("legacy service ordering changed: %v", old)
	}
	descriptors, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	if len(descriptors) < 25 {
		t.Fatalf("all-component catalog unexpectedly incomplete: %d", len(descriptors))
	}
	seen := make(map[statussync.TargetID]bool)
	legacy := make([]string, 0)
	for i, descriptor := range descriptors {
		if i > 0 && descriptors[i-1].ID >= descriptor.ID {
			t.Fatalf("catalog not deterministically sorted: %s then %s", descriptors[i-1].ID, descriptor.ID)
		}
		if seen[descriptor.ID] {
			t.Fatalf("catalog contains duplicate ID %q", descriptor.ID)
		}
		seen[descriptor.ID] = true
		parsed, kind, err := statussync.ParseTargetID(string(descriptor.ID))
		if err != nil || parsed != descriptor.ID || kind != descriptor.Kind {
			t.Fatalf("invalid catalog ID %q: %v", descriptor.ID, err)
		}
		// Every descriptor must be usable by the v1 statussync projection
		// without leaking raw file/package paths through owner identifiers.
		projection := statussync.Target{
			ID: descriptor.ID, Kind: descriptor.Kind, Owner: descriptor.Owner,
			Phase: statussync.PhaseUnknown, Health: statussync.HealthUnknown,
			ObservedAt: time.Now().UTC(),
		}
		if err := projection.Validate(); err != nil {
			t.Fatalf("catalog cannot be projected to typed status target %s: %v", descriptor.ID, err)
		}
		for _, dependency := range append(append([]statussync.TargetID{}, descriptor.Dependencies...), descriptor.Impact...) {
			if _, _, err := statussync.ParseTargetID(string(dependency)); err != nil {
				t.Fatalf("invalid dependency/impact %q of %s: %v", dependency, descriptor.ID, err)
			}
		}
		if descriptor.LegacyService != "" {
			legacy = append(legacy, descriptor.LegacyService)
		}
		if descriptor.State == ComponentDisabled || descriptor.State == ComponentUnsupported {
			for _, action := range descriptor.Actions {
				if action.Supported && descriptor.LegacyService == "" {
					t.Fatalf("disabled/unsupported %s advertises nonlegacy executable action: %+v", descriptor.ID, action)
				}
			}
		}
	}
	slices.Sort(legacy)
	want := append([]string{}, old...)
	slices.Sort(want)
	if !reflect.DeepEqual(legacy, want) {
		t.Fatalf("catalog legacy restart projection drift: %v != %v", legacy, want)
	}
	disabled := catalogByID(t, descriptors, "upstream:disabled")
	if disabled.State != ComponentDisabled || disabled.LegacyService != "" || len(disabled.Actions) == 0 || disabled.Actions[0].Supported {
		t.Fatalf("disabled upstream was granted a restart action: %+v", disabled)
	}
	restartable := catalogByID(t, descriptors, "upstream:alpha:beta")
	if restartable.State != ComponentSupported || len(restartable.Actions) != 2 ||
		restartable.Actions[0].Name != statussync.ActionRestart || !restartable.Actions[0].MayLoseRuntimeState ||
		restartable.Actions[1].Name != statussync.ActionRefresh || !restartable.Actions[1].Supported ||
		restartable.Actions[1].Operation != capability.RuntimeServiceRestart || !restartable.Actions[1].Disruptive ||
		!restartable.Actions[1].MayLoseRuntimeState {
		t.Fatalf("upstream restart/refresh capability drift: %+v", restartable)
	}
	for _, id := range []statussync.TargetID{"service:telegram", "service:agent-manager", "service:oauth", "service:configuration", "integration:codegraph", "integration:typesafe", "integration:chatgpt-web", "service:mcp-http", "service:notifications", "desktop:native-webviews"} {
		_ = catalogByID(t, descriptors, id)
	}
	if native := catalogByID(t, descriptors, "desktop:native-webviews"); native.State != ComponentInspectOnly || !native.NativeOwner || len(native.Actions) != 0 {
		t.Fatalf("Go claimed Rust-owned WebView lifecycle: %+v", native)
	}
	if missing := catalogByID(t, descriptors, "service:telegram"); missing.State != ComponentUnsupported || len(missing.Actions) != 0 {
		t.Fatalf("missing Telegram domain owner was treated as restartable: %+v", missing)
	}
	if strings.Join(old, "|") != strings.Join(a.RestartableServices(), "|") {
		t.Fatal("catalog inspection mutated the legacy services list")
	}
	if len(client.connected) != 0 || len(client.closed) != 0 || len(client.refreshed) != 0 {
		t.Fatalf("catalog read attempted upstream network or mutation operations: %+v", client)
	}
}

func TestComponentCatalogRejectsConflictingAndCyclicDomainDependencies(t *testing.T) {
	base := []ComponentDescriptor{
		{ID: "runtime", Kind: statussync.KindRuntime},
		{ID: "service:one", Kind: statussync.KindService, Dependencies: []statussync.TargetID{"runtime"}},
		{ID: "service:two", Kind: statussync.KindService, Dependencies: []statussync.TargetID{"service:one"}},
	}
	if !validComponentDependencies(base) {
		t.Fatal("valid dependency chain was rejected")
	}
	for name, mutate := range map[string]func([]ComponentDescriptor) []ComponentDescriptor{
		"dangling": func(c []ComponentDescriptor) []ComponentDescriptor {
			c[1].Dependencies = []statussync.TargetID{"service:missing"}
			return c
		},
		"self edge": func(c []ComponentDescriptor) []ComponentDescriptor {
			c[1].Dependencies = []statussync.TargetID{"service:one"}
			return c
		},
		"cycle": func(c []ComponentDescriptor) []ComponentDescriptor {
			c[1].Dependencies = []statussync.TargetID{"service:two"}
			return c
		},
		"dangling impact": func(c []ComponentDescriptor) []ComponentDescriptor {
			c[1].Impact = []statussync.TargetID{"service:missing"}
			return c
		},
		"duplicate identity": func(c []ComponentDescriptor) []ComponentDescriptor {
			return append(c, c[1])
		},
	} {
		t.Run(name, func(t *testing.T) {
			items := append([]ComponentDescriptor(nil), base...)
			items = mutate(items)
			if validComponentDependencies(items) {
				t.Fatal("invalid owner graph accepted")
			}
		})
	}
}

func TestComponentCatalogReflectsLiveUpstreamAndWorkspaceOwnersAndRedactsPaths(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	workspaceRoot := t.TempDir()
	mgr := workspace.NewManager(t.TempDir() + "/workspaces.json")
	workspaceRecord, err := mgr.Register(workspaceRoot)
	if err != nil {
		t.Fatal(err)
	}
	upstreamManager := upstream.NewManagerWithClient(nil, &restartUpstreamClient{})
	a := &App{Config: config.NewRuntimeStore(config.Default()), Tools: &tools.Runtime{Workspaces: mgr}, Upstream: upstreamManager}
	first, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	ws := catalogByID(t, first, statussync.TargetID("workspace:"+workspaceRecord.ID))
	if ws.WorkspaceID != workspaceRecord.ID || ws.State != ComponentInspectOnly || ws.LegacyService != "" || len(ws.Actions) != 0 {
		t.Fatalf("workspace should be scoped and inspect-only: %+v", ws)
	}
	encoded, err := json.Marshal(first)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), workspaceRoot) || strings.Contains(string(encoded), "workspace_id") || strings.Contains(string(encoded), "LegacyService") {
		t.Fatalf("catalog serialized private workspace/legacy metadata: %s", encoded)
	}
	additionalRoot := t.TempDir()
	additionalWorkspace, err := mgr.Register(additionalRoot)
	if err != nil {
		t.Fatal(err)
	}
	if err := upstreamManager.Add(upstream.Server{ID: "new:connection", Enabled: true, Transport: "stdio", Command: "echo"}); err != nil {
		t.Fatal(err)
	}
	second, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	if added := catalogByID(t, second, statussync.TargetID("workspace:"+additionalWorkspace.ID)); added.WorkspaceID != additionalWorkspace.ID {
		t.Fatalf("new canonical workspace did not enter the live catalog: %+v", added)
	}
	if service := catalogByID(t, second, "upstream:new:connection"); service.LegacyService != "upstream:new:connection" {
		t.Fatalf("new upstream did not enter canonical catalog: %+v", service)
	}
	if !slices.Equal(a.RestartableServices(), []string{"upstream:new:connection"}) {
		t.Fatalf("legacy services did not reflect live upstream: %v", a.RestartableServices())
	}
	if err := upstreamManager.Remove("new:connection"); err != nil {
		t.Fatal(err)
	}
	third, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	for _, descriptor := range third {
		if descriptor.ID == "upstream:new:connection" {
			t.Fatal("removed upstream survived owner discovery")
		}
	}
	if len(a.RestartableServices()) != 0 {
		t.Fatal("removed upstream survived released service discovery")
	}
}

func TestComponentCatalogUnsupportedOwnersAndInvalidIDsCannotBecomeActions(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	var nilApp *App
	if _, err := nilApp.ComponentDescriptors(); err == nil {
		t.Fatal("nil App unexpectedly owns a component catalog")
	}
	a := &App{}
	list, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	if len(a.RestartableServices()) != 0 {
		t.Fatal("catalog manufactured a restartable service")
	}
	for _, item := range list {
		if item.LegacyService != "" || (item.Kind == statussync.KindService && item.State == ComponentSupported) {
			t.Fatalf("empty App advertised component action: %+v", item)
		}
	}
	manager := upstream.NewManagerWithClient(nil, &restartUpstreamClient{})
	if err := manager.Add(upstream.Server{ID: "contains invalid whitespace", Enabled: true, Transport: "stdio", Command: "echo"}); err != nil {
		// Owner-side validation is also a correct fail-closed outcome.
		return
	}
	a.Upstream = manager
	list, err = a.ComponentDescriptors()
	if err == nil || list != nil {
		t.Fatalf("invalid domain-owned ID did not fail the whole catalog closed: %v", err)
	}
	if strings.Contains(err.Error(), "invalid whitespace") {
		t.Fatalf("invalid owner ID leaked through catalog error: %v", err)
	}
}

func TestComponentCatalogScopedResetAndConfigChangesDoNotGrantGlobalActions(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := config.Default()
	a := &App{Config: config.NewRuntimeStore(cfg), Tools: &tools.Runtime{Shell: &shellruntime.Manager{}}}
	first, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	reset := catalogByID(t, first, "service:shell-sessions")
	if len(reset.Actions) != 1 || reset.Actions[0].Name != statussync.ActionReset ||
		!reset.Actions[0].Supported || !reset.Actions[0].RequiresWorkspace || !reset.Actions[0].RequiresResource ||
		!reset.Actions[0].MayLoseRuntimeState || reset.LegacyService != "" {
		t.Fatalf("scoped session reset became a global reset/restart: %+v", reset)
	}
	web := catalogByID(t, first, "integration:chatgpt-web")
	if web.State != ComponentInspectOnly || web.Enabled == nil || !*web.Enabled {
		t.Fatalf("enabled ChatGPT Web descriptor = %+v", web)
	}
	disabled := cfg
	disabled.Integrations.ChatGPTWeb.Enabled = false
	if _, err := a.Config.Update(func(config.Config) (config.Config, error) { return disabled, nil }); err != nil {
		t.Fatal(err)
	}
	second, err := a.ComponentDescriptors()
	if err != nil {
		t.Fatal(err)
	}
	web = catalogByID(t, second, "integration:chatgpt-web")
	if web.State != ComponentDisabled || web.Enabled == nil || *web.Enabled {
		t.Fatalf("disabled ChatGPT Web descriptor = %+v", web)
	}
	if len(a.RestartableServices()) != 0 {
		t.Fatal("inspect-only integration or resettable sessions became legacy services")
	}
	if earlier := catalogByID(t, first, "integration:chatgpt-web"); earlier.State != ComponentInspectOnly || !*earlier.Enabled {
		t.Fatal("later owner snapshot mutated earlier descriptor")
	}
}
