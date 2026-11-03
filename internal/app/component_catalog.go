package app

import (
	"errors"
	"sort"
	"strings"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/integrations"
	"go.mewis.me/codemcp/internal/runtime/statussync"
	"go.mewis.me/codemcp/internal/tunnel"
)

// ComponentDescriptor extends the existing App service-owner inventory into
// the canonical *read-only* component catalog. It is a freshly computed view
// of existing domain owners, not another lifecycle or authorization registry.
// It deliberately excludes free-form names, paths, errors and secrets.
type ComponentDescriptor struct {
	ID            statussync.TargetID   `json:"id"`
	Kind          statussync.Kind       `json:"kind"`
	Owner         string                `json:"owner"`
	WorkspaceID   string                `json:"-"` // canonical private scope, not public metadata
	State         ComponentAvailability `json:"state"`
	Enabled       *bool                 `json:"enabled"`
	Configured    *bool                 `json:"configured"`
	Actions       []ComponentAction     `json:"actions"`
	Dependencies  []statussync.TargetID `json:"dependencies"`
	Impact        []statussync.TargetID `json:"impact"`
	NativeOwner   bool                  `json:"native_owner"`
	LegacyService string                `json:"-"` // preexisting cm service name, never a new operation
}

type ComponentAvailability string

const (
	ComponentSupported   ComponentAvailability = "supported"
	ComponentDisabled    ComponentAvailability = "disabled"
	ComponentInspectOnly ComponentAvailability = "inspect_only"
	ComponentUnsupported ComponentAvailability = "unsupported"
	ComponentUnavailable ComponentAvailability = "unavailable"
)

type ComponentAction struct {
	Name                statussync.Action `json:"name"`
	Operation           capability.ID     `json:"operation,omitempty"`
	Supported           bool              `json:"supported"`
	Disruptive          bool              `json:"disruptive"`
	MayLoseRuntimeState bool              `json:"may_lose_runtime_state"`
	RequiresWorkspace   bool              `json:"requires_workspace"`
	RequiresResource    bool              `json:"requires_resource"`
}

// ComponentDescriptors is the sole extended projection of App's existing
// service-owner list. Each call snapshots the live domain owners anew, so
// dynamically added/removed upstreams and workspaces cannot become stale.
// This method must never perform an external network probe or mutate owners.
func (a *App) ComponentDescriptors() ([]ComponentDescriptor, error) {
	if a == nil {
		return nil, errors.New("runtime component owner is unavailable")
	}
	var cfg config.Config
	hasConfig := a.Config != nil
	if hasConfig {
		cfg = a.Config.Snapshot()
	}
	items := make([]ComponentDescriptor, 0, 40)
	seen := make(map[statussync.TargetID]struct{}, 40)
	invalidOwner := false
	add := func(item ComponentDescriptor) {
		// An invalid domain-owned ID must never enter the public sync schema.
		// No raw identifier or owner error is emitted as a catalog error.
		id, kind, err := statussync.ParseTargetID(string(item.ID))
		if err != nil || kind != item.Kind || id != item.ID || item.Owner == "" {
			invalidOwner = true
			return
		}
		if _, exists := seen[item.ID]; exists {
			invalidOwner = true
			return
		}
		seen[item.ID] = struct{}{}
		item.Dependencies = append([]statussync.TargetID{}, item.Dependencies...)
		item.Impact = append([]statussync.TargetID{}, item.Impact...)
		item.Actions = append([]ComponentAction{}, item.Actions...)
		items = append(items, item)
	}
	boolRef := func(value bool) *bool { return &value }
	serviceID := func(name string) statussync.TargetID { return statussync.TargetID("service:" + name) }
	add(ComponentDescriptor{
		ID: "runtime", Kind: statussync.KindRuntime, Owner: "app.App",
		State: ComponentInspectOnly, Actions: []ComponentAction{},
	})

	// Extend exactly the existing restartable service owners, rather than
	// maintaining another independent map of the same restart handlers.
	for _, owner := range a.legacyRestartableOwners() {
		id := serviceID(owner.name)
		kind := statussync.KindService
		if strings.HasPrefix(owner.name, "upstream:") {
			id = statussync.TargetID(owner.name)
			kind = statussync.KindUpstream
		}
		entry := ComponentDescriptor{
			ID: id, Kind: kind, Owner: owner.owner, State: ComponentSupported,
			Dependencies:  []statussync.TargetID{"runtime"},
			Actions:       []ComponentAction{{Name: statussync.ActionRestart, Operation: capability.RuntimeServiceRestart, Supported: true, Disruptive: true}},
			LegacyService: owner.name,
		}
		if kind == statussync.KindUpstream {
			entry.Actions[0].MayLoseRuntimeState = true // live upstream connection is replaced
			// The existing per-upstream forced discovery is dispatched by the
			// same handler as restart. Do not promise a non-disruptive refresh.
			entry.Actions = append(entry.Actions, ComponentAction{
				Name: statussync.ActionRefresh, Operation: capability.RuntimeServiceRestart,
				Supported: true, Disruptive: true, MayLoseRuntimeState: true,
			})
		}
		switch owner.name {
		case "tunnel":
			entry.Actions[0].MayLoseRuntimeState = true // current tunnel generation disconnects
			entry.Actions = append(entry.Actions, ComponentAction{Name: statussync.ActionReconnect, Operation: capability.RuntimeServiceRestart, Supported: true, Disruptive: true})
			if hasConfig {
				entry.Enabled = boolRef(cfg.Tunnel.Enabled)
				entry.Configured = boolRef(tunnel.Configured(cfg.Tunnel))
			}
		case "telegram":
			entry.Actions[0].MayLoseRuntimeState = true // polling generation/offset is replaced
			if hasConfig {
				entry.Enabled = boolRef(cfg.Telegram.Enabled)
			}
			entry.Impact = []statussync.TargetID{serviceID("telegram-topics"), serviceID("telegram-logs-mini-app"), serviceID("telegram-pairing")}
		case "approval-explain":
			if hasConfig {
				entry.Enabled = boolRef(cfg.Explain.Mode != config.ExplainOff)
			}
		case "approval-notifications":
			if hasConfig {
				entry.Enabled = boolRef(cfg.Notifications.Approval.Enabled)
			}
		case "background-notifications":
			if hasConfig {
				entry.Enabled = boolRef(cfg.Notifications.BackgroundJob.Enabled)
			}
		}
		if entry.Enabled != nil && !*entry.Enabled {
			entry.State = ComponentDisabled
		}
		add(entry)
	}
	// A missing owner remains visible as unsupported. It must not advertise an
	// executable restart or enter the legacy service list.
	for _, item := range []struct{ name, owner string }{
		{"tunnel", "tunnel.Client"}, {"telegram", "telegram.Runtime"},
		{"approval-explain", "application.ApprovalExplainService"},
		{"approval-notifications", "notification.ApprovalBridge"},
		{"background-notifications", "notification.BackgroundJobBridge"},
	} {
		if _, present := seen[serviceID(item.name)]; present {
			continue
		}
		add(ComponentDescriptor{
			ID: serviceID(item.name), Kind: statussync.KindService, Owner: item.owner,
			State: ComponentUnsupported, Actions: []ComponentAction{}, Dependencies: []statussync.TargetID{"runtime"},
		})
	}
	// Disabled upstreams are discoverable, but they are never added to the
	// legacy /services list or granted a restart action by the catalog.
	if a.Upstream != nil {
		for _, server := range a.Upstream.List() {
			if server.ID == "" || server.Enabled {
				continue
			}
			add(ComponentDescriptor{
				ID: statussync.TargetID("upstream:" + server.ID), Kind: statussync.KindUpstream,
				Owner: "upstream.Manager", State: ComponentDisabled, Enabled: boolRef(false),
				Actions: []ComponentAction{{Name: statussync.ActionRestart}, {Name: statussync.ActionRefresh}}, Dependencies: []statussync.TargetID{"runtime"},
			})
		}
	}
	// Inactive or unconfigured optional surfaces remain visible as unknown,
	// disabled or inspect-only resources. Never synthesize process restarts.
	core := []struct {
		id, owner string
		enabled   *bool
		state     ComponentAvailability
		depends   []statussync.TargetID
	}{
		{"mcp-http", "mcp.HTTPRuntime", conditionalBool(hasConfig, cfg.HTTP.MCP.Enabled), ComponentInspectOnly, nil},
		{"telegram-topics", "telegram.Runtime", conditionalBool(hasConfig, cfg.Telegram.TopicsEnabled), ComponentInspectOnly, []statussync.TargetID{serviceID("telegram")}},
		{"telegram-logs-mini-app", "telegram.LogsMiniAppRuntime", conditionalBool(hasConfig, cfg.Telegram.LogsMiniApp.Enabled), ComponentInspectOnly, []statussync.TargetID{serviceID("telegram")}},
		{"telegram-pairing", "telegram.PairingStore", nil, ComponentInspectOnly, []statussync.TargetID{serviceID("telegram")}},
		{"notifications", "notification.Coordinator", nil, ComponentInspectOnly, nil},
		{"completion-manager", "history.completion.Service", nil, ComponentInspectOnly, nil},
		{"completion-notifications", "notification.CompletionHook", conditionalBool(hasConfig, cfg.Notifications.Completion.Enabled), ComponentInspectOnly, []statussync.TargetID{serviceID("notifications"), serviceID("completion-manager")}},
		{"agent-manager", "agent.Manager", nil, ComponentInspectOnly, nil},
		{"approval-manager", "approval.Manager", nil, ComponentInspectOnly, nil},
		{"execution-hub", "runtime.shell.ExecutionHub", nil, ComponentInspectOnly, nil},
		{"process-manager", "runtime.shell.ProcessManager", nil, ComponentInspectOnly, nil},
		{"shell-sessions", "runtime.shell.Manager", nil, ComponentInspectOnly, nil},
		{"workspace-containers", "workspace.Manager", nil, ComponentInspectOnly, nil},
		{"oauth", "oauth.Store", nil, ComponentInspectOnly, nil},
		{"telemetry", "telemetry.product", conditionalBool(hasConfig, config.ResolveTelemetryEnabled(cfg, true).Enabled), ComponentInspectOnly, nil},
		{"configuration", "config.RuntimeStore", nil, ComponentInspectOnly, nil},
	}
	for _, resource := range core {
		state := resource.state
		if resource.enabled != nil && !*resource.enabled {
			state = ComponentDisabled
		}
		entry := ComponentDescriptor{
			ID: serviceID(resource.id), Kind: statussync.KindService, Owner: resource.owner,
			State: state, Enabled: resource.enabled, Actions: []ComponentAction{}, Dependencies: resource.depends,
		}
		if resource.id == "shell-sessions" && a.Tools != nil && a.Tools.Shell != nil {
			// shell.Manager.Reset is scoped to (workspace, path). It cannot
			// be represented as a global manager restart or reset-all action.
			entry.Actions = []ComponentAction{{
				Name: statussync.ActionReset, Operation: capability.ShellReset, Supported: true, Disruptive: true,
				MayLoseRuntimeState: true, RequiresWorkspace: true, RequiresResource: true,
			}}
		}
		add(entry)
	}
	// The Node REPL worker is owned by the node_repl MCP tool, one instance per
	// authorized workspace. It is NOT a process-wide restartable service: the
	// existing tool's reset action requires a verified workspace ID and loses
	// that workspace's in-memory JavaScript state. Never call its status here,
	// because that would create a worker as a side effect of passive inspection.
	if a.Tools != nil && a.Tools.Registry != nil {
		if _, exists := a.Tools.Registry.Schema("node_repl"); exists && a.Tools.Workspaces != nil {
			add(ComponentDescriptor{
				ID: serviceID("node-repl"), Kind: statussync.KindService,
				Owner: "jsruntime.Manager", State: ComponentInspectOnly,
				Dependencies: []statussync.TargetID{"runtime"},
				Actions:      []ComponentAction{{Name: statussync.ActionReset, RequiresWorkspace: true, RequiresResource: true, MayLoseRuntimeState: true}},
			})
		}
	}
	allIntegrations := []struct {
		id      integrations.ID
		enabled bool
		owner   string
	}{
		{integrations.PonytailID, cfg.Integrations.Ponytail.Active, "integrations.ponytail"},
		{integrations.KarpathyID, cfg.Integrations.Karpathy.Enabled, "integrations.karpathy"},
		{integrations.CavemanID, cfg.Integrations.Caveman.Active, "integrations.caveman"},
		{integrations.FanoutID, cfg.Integrations.Fanout.Active, "integrations.fanout"},
		{integrations.RTKID, cfg.Integrations.RTK.Enabled, "tools.Runtime"},
		{integrations.CodeGraphID, cfg.Integrations.CodeGraph.Enabled, "integrations.codegraph"},
		{integrations.TypeSafeID, cfg.Integrations.TypeSafe.Enabled, "integrations.semantic"},
		{integrations.CFTunnelID, a.CFTunnel != nil, "application.CFTunnelService"},
		{integrations.BrowserID, cfg.Integrations.Browser.Enabled, "integrations.browser"},
		{integrations.ChatGPTWebID, cfg.Integrations.ChatGPTWeb.Enabled, "application.ChatGPTWebService"},
	}
	for _, integration := range allIntegrations {
		state := ComponentInspectOnly
		if integration.id == integrations.CFTunnelID && a.CFTunnel == nil {
			state = ComponentUnavailable
		}
		if hasConfig && integration.id != integrations.CFTunnelID && !integration.enabled {
			state = ComponentDisabled
		}
		var configured *bool
		if hasConfig {
			switch integration.id {
			case integrations.RTKID:
				configured = boolRef(strings.TrimSpace(cfg.Integrations.RTK.Path) != "")
			case integrations.CodeGraphID:
				configured = boolRef(strings.TrimSpace(cfg.Integrations.CodeGraph.Path) != "")
			}
		}
		var actions []ComponentAction
		// CodeGraph's canonical sync operation refreshes ONE authorized
		// workspace index. It is not a restart or an action executable by the
		// generic component restart adapter; domain authorization and workspace
		// lookup remain with the existing application operation dispatcher.
		if integration.id == integrations.CodeGraphID && hasConfig && integration.enabled && state == ComponentInspectOnly &&
			a.Operations != nil && a.Operations.Bound(capability.IntegrationCodeGraphWorkspaceSync) &&
			a.Tools != nil && a.Tools.Workspaces != nil {
			state = ComponentSupported
			actions = []ComponentAction{{
				Name: statussync.ActionRefresh, Operation: capability.IntegrationCodeGraphWorkspaceSync,
				Supported: true, RequiresWorkspace: true, RequiresResource: true,
			}}
		}
		// Refresh/reconcile is available only through owning domain APIs in
		// approved bindings; an inspect-only entry makes no restart promise.
		add(ComponentDescriptor{
			ID: statussync.TargetID("integration:" + integration.id), Kind: statussync.KindIntegration,
			Owner: integration.owner, State: state, Enabled: conditionalBool(hasConfig && integration.id != integrations.CFTunnelID, integration.enabled),
			Configured: configured,
			Actions:    actions,
		})
	}
	add(ComponentDescriptor{
		ID: "desktop:native-webviews", Kind: statussync.KindDesktop,
		Owner: "desktop.tauri.native", State: ComponentInspectOnly,
		NativeOwner: true, Actions: []ComponentAction{},
	})
	// Workspace ownership is canonical from the workspace manager; never
	// publish its path, allow_dirs or raw availability error to the catalog.
	if a.Tools != nil && a.Tools.Workspaces != nil {
		workspaces, err := a.Tools.Workspaces.List()
		if err != nil {
			return nil, errors.New("workspace component inventory is unavailable")
		}
		for _, workspace := range workspaces {
			state := ComponentInspectOnly
			if !workspace.Available() {
				state = ComponentUnavailable
			}
			add(ComponentDescriptor{
				ID: statussync.TargetID("workspace:" + workspace.ID), Kind: statussync.KindWorkspace,
				Owner: "workspace.Manager", State: state, WorkspaceID: workspace.ID,
				Actions: []ComponentAction{}, Dependencies: []statussync.TargetID{"runtime"},
			})
		}
	}
	if invalidOwner || !validComponentDependencies(items) {
		return nil, errors.New("component inventory has an invalid or conflicting domain owner")
	}
	sort.Slice(items, func(i, j int) bool { return items[i].ID < items[j].ID })
	return items, nil
}

func validComponentDependencies(items []ComponentDescriptor) bool {
	byID := make(map[statussync.TargetID]ComponentDescriptor, len(items))
	for _, item := range items {
		if _, exists := byID[item.ID]; exists {
			return false
		}
		byID[item.ID] = item
	}
	for _, item := range items {
		for _, target := range append(append([]statussync.TargetID{}, item.Dependencies...), item.Impact...) {
			if target == item.ID {
				return false
			}
			if _, exists := byID[target]; !exists {
				return false
			}
		}
	}
	state := make(map[statussync.TargetID]uint8, len(items))
	var visit func(statussync.TargetID) bool
	visit = func(id statussync.TargetID) bool {
		if state[id] == 1 {
			return false
		}
		if state[id] == 2 {
			return true
		}
		state[id] = 1
		for _, dependency := range byID[id].Dependencies {
			if !visit(dependency) {
				return false
			}
		}
		state[id] = 2
		return true
	}
	for _, item := range items {
		if !visit(item.ID) {
			return false
		}
	}
	return true
}

func conditionalBool(known, value bool) *bool {
	if !known {
		return nil
	}
	return &value
}
