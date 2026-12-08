package capability

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

const DesktopCoverageVersion = 1

type DesktopCoverageState string

const (
	DesktopCoverageGap    DesktopCoverageState = "gap"
	DesktopCoverageLive   DesktopCoverageState = "live"
	DesktopCoverageExempt DesktopCoverageState = "exempt"
)

type DesktopCoverageMode string

const (
	DesktopModeNormal    DesktopCoverageMode = "normal"
	DesktopModeDeveloper DesktopCoverageMode = "developer"
	DesktopModeInternal  DesktopCoverageMode = "internal"
)

type DesktopCoverageRow struct {
	Operation       ID                   `json:"operation"`
	ResourceKind    string               `json:"resource_kind"`
	CanonicalOwner  string               `json:"canonical_owner"`
	Kind            Kind                 `json:"kind"`
	Audience        Audience             `json:"audience"`
	Authorization   AuthorizationClass   `json:"authorization"`
	Risk            MutationRisk         `json:"risk"`
	Confirmation    ConfirmationPolicy   `json:"confirmation"`
	Effects         SemanticEffects      `json:"effects"`
	CLIBinding      CLIBinding           `json:"cli_binding"`
	MCPTools        []string             `json:"mcp_tools"`
	DesktopContract SurfaceContract      `json:"desktop_contract"`
	State           DesktopCoverageState `json:"state"`
	Mode            DesktopCoverageMode  `json:"mode"`
	Route           string               `json:"route,omitempty"`
	ResourceScope   string               `json:"resource_scope"`
	Availability    string               `json:"availability"`
	TypedInput      string               `json:"typed_input"`
	TypedOutput     string               `json:"typed_output"`
	Preconditions   string               `json:"preconditions"`
	Progress        string               `json:"progress"`
	TestEvidence    []string             `json:"test_evidence,omitempty"`
	SourceEvidence  string               `json:"source_evidence"`
	Reason          string               `json:"reason"`
}

type DesktopCoverageEntryPoint struct {
	Name         string               `json:"name"`
	Source       string               `json:"source"`
	Mode         DesktopCoverageMode  `json:"mode"`
	Owner        string               `json:"owner"`
	Status       DesktopCoverageState `json:"status"`
	Requirement  string               `json:"requirement"`
	TestEvidence []string             `json:"test_evidence,omitempty"`
}

type DesktopCoverageReport struct {
	Version          int                         `json:"version"`
	InventoryVersion int                         `json:"inventory_version"`
	DesktopActive    bool                        `json:"desktop_active"`
	Operations       []DesktopCoverageRow        `json:"operations"`
	Native           []DesktopCoverageEntryPoint `json:"native"`
	UIEntryPoints    []DesktopCoverageEntryPoint `json:"ui_entry_points"`
}

var desktopResourceRoutes = map[string]string{
	"agent": "/agents", "auth": "/runtime", "cli": "/runtime", "completion": "/agents",
	"config": "/runtime", "directory": "/workspaces", "doctor": "/runtime",
	"execution": "/activity", "file": "/workspaces", "git": "/workspaces",
	"health": "/runtime", "history": "/runtime", "install": "/runtime",
	"instruction": "/workspaces", "integration": "/integrations", "llm": "/llm",
	"logs": "/activity", "managed-agent": "/agents", "mcp": "/runtime",
	"memory": "/workspaces", "network": "/runtime", "node": "/runtime",
	"notification": "/runtime", "patch": "/workspaces", "plan": "/workspaces",
	"process": "/activity", "project": "/workspaces", "prompt": "/prompts",
	"request": "/approvals", "rules": "/workspaces", "runtime": "/runtime",
	"screenshot": "/runtime", "search": "/workspaces", "server": "/runtime",
	"shell": "/runtime", "skill": "/prompts", "status": "/runtime",
	"telegram": "/connections", "telemetry": "/runtime", "tools": "/runtime",
	"tunnel": "/connections", "update": "/runtime", "upstream": "/upstream",
	"version": "/runtime", "workspace": "/workspaces", "activity": "/activity",
}

func DesktopCoverageSnapshot() (DesktopCoverageReport, error) {
	report := DesktopCoverageReport{
		Version:          DesktopCoverageVersion,
		InventoryVersion: InventoryVersion,
		DesktopActive:    SurfaceActive(SurfaceDesktop),
		Native: []DesktopCoverageEntryPoint{
			{"native.runtime.discovery", "desktop/src-tauri/src/native/runtime/launcher/discovery.rs", DesktopModeNormal, "rust-native", DesktopCoverageLive, "Missing, stopped and invalid runtime targets produce typed status; wrong root, platform or kind, Ready without a run ID and non-JSON output are rejected.", []string{
				"desktop/src-tauri/src/native/runtime/launcher/discovery.rs#inspection_reports_missing_and_stopped_targets_and_rejects_invalid_identity",
				"desktop/src-tauri/src/native/runtime/launcher/platform.rs#unsupported_and_malformed_host_targets_never_execute",
			}},
			{"native.runtime.bootstrap", "desktop/src-tauri/src/native/runtime/launcher/bootstrap.rs", DesktopModeNormal, "rust-native/go-install", DesktopCoverageLive, "Validated, redacted single-target bootstrap of an existing executable; a missing executable is a prerequisite, with no clean-machine supply claim.", []string{
				"desktop/src-tauri/src/native/runtime/launcher/bootstrap.rs#bootstrap_ticket_and_binding_remain_validated_and_redacted",
				"desktop/src-tauri/src/native/runtime/launcher/process.rs#missing_runtime_executable_is_a_prerequisite_not_a_failed_install",
			}},
			{"native.runtime.lifecycle", "desktop/src-tauri/src/native/runtime/launcher/lifecycle.rs", DesktopModeNormal, "rust-native/go-runtime", DesktopCoverageLive, "Lifecycle actions run only for the exact inspected target, generation, state and run with confirmation, and the outcome is a fresh inspection, never an ACK.", []string{
				"desktop/src-tauri/src/native/runtime/launcher/lifecycle.rs#lifecycle_command_refuses_unadvertised_operations_without_running_anything",
				"desktop/src-tauri/src/native/runtime/launcher/lifecycle.rs#confirmed_lifecycle_uses_exact_target_scope_argv_and_returns_a_fresh_inspection",
				"desktop/src-tauri/src/native/runtime/manager.rs#offline_lifecycle_requires_fresh_target_generation_state_confirmation_and_binary",
				"desktop/src-tauri/src/native/runtime/manager.rs#native_lifecycle_rejects_missing_or_replaced_run_when_runtime_is_running",
			}},
			{"native.runtime.dev-restart", "desktop/src-tauri/src/native/runtime/manager/dev_restart.rs", DesktopModeDeveloper, "rust-native", DesktopCoverageLive, "Developer-only source build and Dev Restart accept only the exact managed, running, non-conflicted target with a verified source profile, using argv only.", []string{
				"desktop/src-tauri/src/native/runtime/manager/dev_restart.rs#development_restart_accepts_only_the_exact_managed_running_nonconflicted_target",
				"desktop/src-tauri/src/native/runtime/launcher/dev_restart.rs#developer_rebuild_requires_matching_windows_profile_and_valid_target",
				"desktop/src-tauri/src/native/runtime/launcher/dev_restart.rs#native_windows_development_steps_use_argv_only_and_the_cached_cli",
			}},
			{"native.webview.lifecycle", "desktop/src-tauri/src/native/websurface/placement.rs", DesktopModeNormal, "rust-native", DesktopCoverageLive, "Native WebView placement and bounds are Rust-owned: the overlay waits for the park ACK, stale callbacks cannot unpark, and each surface keeps its own owner.", []string{
				"desktop/src-tauri/src/native/websurface/placement.rs#changing_route_never_unparks_a_hidden_agent_and_preserves_requested_state",
				"desktop/src-tauri/src/native/websurface/placement.rs#showing_another_agent_parks_previous_without_parking_primary",
				"desktop/src-tauri/src/native/websurface/placement.rs#stale_bounds_and_route_callbacks_cannot_restore_occluded_surface",
				"desktop/src-tauri/src/native/websurface/registry_tests.rs#shell_parking_confirmation_fails_closed_when_native_host_cannot_confirm",
				"desktop/src-tauri/src/native/websurface/registry_tests.rs#reapplying_native_bounds_never_changes_parked_presentation_state",
				"desktop/src/shell/overlay-readiness.test.ts#waits for the WebView2 parking receipt on every native route",
			}},
			{"native.tunnel.reconnect", "desktop/src/shell/use-tunnel-reconnect.ts", DesktopModeNormal, "rust-native/go-tunnel", DesktopCoverageLive, "Manual reconnect is a Go tunnel restart plus native transport: success needs the same operation's terminal ready receipt and a fresh tunnel owner, never a native ACK.", []string{
				"desktop/src/shell/use-tunnel-reconnect.test.tsx#verifies reconnect only from the same operation's terminal ready on canonical Go revisions",
				"desktop/src/shell/use-tunnel-reconnect.test.tsx#rejects an unconfirmed reconnect before any gateway call",
				"desktop/src/shell/use-tunnel-reconnect.test.tsx#rejects a PID-only acknowledgement and never reports connection",
				"desktop/src-tauri/src/native/runtime/manager/gateway.rs#restart_rejects_pid_only_acknowledgement_and_legacy_name_input",
			}},
		},
		UIEntryPoints: []DesktopCoverageEntryPoint{
			{Name: "llm.management", Source: "desktop/src/operator/llm/index.tsx", Mode: DesktopModeNormal, Owner: "go-runtime", Status: DesktopCoverageLive, Requirement: "First-class Go-owned LLM provider inventory/details, model discovery/selection, managed credentials and current-run bounded operator actions; never reveal provider tokens.", TestEvidence: []string{
				"desktop/src/operator/llm/index.test.tsx#loads a provider list, status, core guards, model discovery and selection through bound runtime",
				"desktop/src/operator/llm/index.test.tsx#sets a credential only via privileged one-time native command with target/run fencing and masked result",
				"desktop/src/operator/llm/index.test.tsx#requires destructive confirmation before removing custom provider or clearing a managed credential",
				"desktop/src/operator/llm/index.test.tsx#blocks all Go and protected credential operations on a stale session and rejects foreign model catalog",
				"desktop/src/operator/llm/provider-reads.test.tsx#uses authenticated canonical provider list and detail, not status inventory",
			}},
			{Name: "prompt.manager", Source: "desktop/src/operator/prompt-manager/page.tsx", Mode: DesktopModeNormal, Owner: "go-runtime", Status: DesktopCoverageLive, Requirement: "Go-bound global and workspace Prompt CRUD, argument-aware render preview, inherited override policy, native target/run/generation binding and skill boundaries.", TestEvidence: []string{"desktop/src/operator/prompt-manager/manager.test.tsx#keeps global Prompt inherited and explicitly creates workspace override", "desktop/src/operator/prompt-manager/manager.test.tsx#passes supplied required arguments to Go renderer, never interpolates in React", "desktop/src/operator/prompt-manager/manager.test.tsx#guards invalid scope binding before any mutation"}},
			{Name: "auto-prompt.session-automation", Source: "desktop/src/openai/use-openai-prompts.ts", Mode: DesktopModeNormal, Owner: "chatgpt-web-shared-sessions", Status: DesktopCoverageGap, Requirement: "Deferred future session-specific Auto Prompt scheduling and injection. Prompt CRUD/preview does not certify session automation or close this gap."},
			{Name: "desktop.settings", Source: "desktop/src/shell/settings-page.tsx", Mode: DesktopModeNormal, Owner: "desktop-local", Status: DesktopCoverageLive, Requirement: "The Desktop-only appearance, notifications, preference and Developer toggle screens never invoke Go runtime configuration; runtime config and developer source controls live under /runtime.", TestEvidence: []string{
				"desktop/src/app.test.tsx#places runtime configuration only in Runtime and keeps Settings desktop-only",
				"desktop/src/app.test.tsx#unlocks Developer Mode in Settings but keeps source/profile controls under Runtime",
				"desktop/src/shell/command-palette.test.tsx#routes Desktop settings locally while runtime setup never invokes local settings",
			}},
			{Name: "runtime.management", Source: "desktop/src/operator/runtime.tsx", Mode: DesktopModeNormal, Owner: "go-runtime", Status: DesktopCoverageLive, Requirement: "Go management and source diagnostics use distinct operator and developer modes; nothing reads Go while offline and stale replies are discarded.", TestEvidence: []string{
				"desktop/src/operator/runtime.test.tsx#never mounts development lifecycle details with Developer Mode off",
				"desktop/src/operator/runtime.test.tsx#opens the setup wizard from Configuration without requiring a connected runtime",
				"desktop/src/operator/runtime.test.tsx#discards an older configuration reply after the inspected runtime changes",
				"desktop/src/operator/runtime-components.test.tsx#denies a changed target generation and never dispatches a mutation",
			}},
			{Name: "command.center", Source: "desktop/src/shell/command-center-catalog.ts", Mode: DesktopModeNormal, Owner: "desktop-shell", Status: DesktopCoverageLive, Requirement: "The keyboard-accessible bound Command Center filters developer commands and stale recent/pinned entries, keeps runtime-target actions distinct from Desktop settings and never dispatches hidden controls.", TestEvidence: []string{
				"desktop/src/shell/command-palette.test.tsx#hides Advanced commands without Developer Mode, then exposes them only when enabled",
				"desktop/src/shell/command-palette.test.tsx#drops removed developer commands from stale recent and pinned lists",
				"desktop/src/shell/command-palette.test.tsx#does not execute saved developer commands through the Command Center run action",
				"desktop/src/shell/command-palette.test.tsx#routes Desktop settings locally while runtime setup never invokes local settings",
			}},
			{Name: "titlebar.system-center", Source: "desktop/src/shell/system-center.tsx", Mode: DesktopModeNormal, Owner: "desktop-shell", Status: DesktopCoverageLive, Requirement: "System Center titlebar/compact entrypoint requires matching Go target/RunID/switch-generation for component health, operation receipts and safe summary; native progress remains separate and Developer tools are mode-gated.", TestEvidence: []string{
				"desktop/src/shell/system-center-entrypoint-contract.test.tsx#renders authenticated Go component detail and bound Runtime navigation",
				"desktop/src/shell/system-center-entrypoint-contract.test.tsx#rejects a foreign-run Go component snapshot in the titlebar",
				"desktop/src/shell/system-center-entrypoint-contract.test.tsx#does not expose Developer tools in normal System Center mode",
			}},
			{Name: "runtime.routes", Source: "desktop/src/shell/routes.tsx", Mode: DesktopModeNormal, Owner: "desktop-shell", Status: DesktopCoverageLive, Requirement: "The shell rejects persisted invalid developer routes, redirects direct /advanced deep links while Developer Mode is off and keeps Desktop-local Settings distinct from Go Runtime management.", TestEvidence: []string{
				"desktop/src/app.test.tsx#rejects a direct Advanced deep link while Developer Mode is disabled",
				"desktop/src/app.test.tsx#unlocks Developer Mode in Settings but keeps source/profile controls under Runtime",
				"desktop/src/shell/navigation.test.tsx#rejects developer deep links and invalid persisted routes without promoting them to sidebar routes",
			}},
			{Name: "sidebar.menus", Source: "desktop/src/shell/navigation-model.ts", Mode: DesktopModeNormal, Owner: "desktop-shell", Status: DesktopCoverageLive, Requirement: "Stable shared sidebar/command route registry with independent Runtime and Desktop Settings, active nested routes, mode-gated Advanced visibility and working responsive navigation.", TestEvidence: []string{
				"desktop/src/shell/navigation.test.tsx#keeps every persisted route in the shared sidebar/command registry",
				"desktop/src/shell/navigation.test.tsx#highlights nested workspace and activity routes without changing the URL",
				"desktop/src/shell/navigation.test.tsx#keeps Desktop-local settings separate from runtime setup and rejects route lookalikes",
				"desktop/src/app.test.tsx#renders the Desktop control center and routes between shell areas",
			}},
			{Name: "native.deep-links", Source: "desktop/src-tauri/src/native/navigation.rs", Mode: DesktopModeNormal, Owner: "rust-native", Status: DesktopCoverageLive, Requirement: "The codemcp://desktop allowlist rejects /advanced, unknown and repeated parameters and maps /setup to Settings; the shell keeps a second route allowlist so a native link cannot bypass route or Developer Mode guards.", TestEvidence: []string{
				"desktop/src-tauri/src/native/navigation.rs#links_accept_only_known_routes_and_sanitized_resource_ids",
				"desktop/src-tauri/src/native/navigation.rs#forwarded_second_instance_reuses_validated_deep_link_intent",
				"desktop/src/lifecycle/navigation.test.tsx#rejects unsupported routes and ignores duplicate notification events",
				"desktop/src/shell/deeplink-auth-boundary.test.tsx#does not promote a direct advanced URL into permission when developer mode is off",
				"desktop/src/app.test.tsx#rejects a direct Advanced deep link while Developer Mode is disabled",
			}},
			{Name: "advanced.generic-json", Source: "desktop/src/shell/routes.tsx", Mode: DesktopModeDeveloper, Owner: "desktop-shell", Status: DesktopCoverageLive, Requirement: "Generic Advanced JSON is not operator coverage: /advanced redirects to Runtime unless Developer Mode is on, protected-secret operations never run from the editor, mutations need explicit confirmation and the Go ACL is never bypassed.", TestEvidence: []string{
				"desktop/src/app.test.tsx#rejects a direct Advanced deep link while Developer Mode is disabled",
				"desktop/src/operator/catalog.test.tsx#never runs a protected-secret operation from the generic JSON editor",
				"desktop/src/operator/catalog.test.tsx#does not invoke mutation operations without an explicit confirmation",
				"desktop/src-tauri/src/native/mod.rs#generic_runtime_invocation_is_shell_only_and_never_carries_protected_operations",
			}},
			{Name: "direct.invocation", Source: "desktop/src/lib/runtime-client.ts", Mode: DesktopModeNormal, Owner: "go-runtime/rust-native", Status: DesktopCoverageLive, Requirement: "Every Desktop invocation carries a typed target/run/generation binding; native checks the trusted shell label on every call and rejects protected-only operation names from the generic route.", TestEvidence: []string{
				"desktop/src/lib/runtime-client.contract.test.ts#requires a target/run/generation binding for every shared Desktop action",
				"desktop/src/lib/runtime-client.contract.test.ts#rejects invalid binding generations and ambiguous identities before native IPC",
				"desktop/src/native/contract.test.ts#preserves target and run fences for runtime and operator operations",
				"desktop/src-tauri/src/native/mod.rs#generic_runtime_invocation_is_shell_only_and_never_carries_protected_operations",
			}},
		},
	}
	for _, spec := range All() {
		domain := strings.SplitN(string(spec.ID), ".", 2)[0]
		route, known := desktopResourceRoutes[domain]
		if strings.HasPrefix(string(spec.ID), "integration.browser.") ||
			strings.HasPrefix(string(spec.ID), "integration.chatgpt-web.") {
			route = "/openai-admin"
		} else if strings.HasPrefix(string(spec.ID), "integration.codegraph.workspace.") {
			route = "/workspaces"
		}
		if !known {
			return DesktopCoverageReport{}, fmt.Errorf("unclassified Desktop resource kind for operation %s", spec.ID)
		}
		owner, ok := CanonicalOwnerFor(spec.ID)
		if !ok || strings.TrimSpace(owner) == "" {
			if spec.Audience != AudienceAgent && spec.Audience != AudienceProtocol {
				return DesktopCoverageReport{}, fmt.Errorf("operator/reviewer operation %s has no canonical owner", spec.ID)
			}
			owner = "unresolved-internal-agent-protocol-owner"
		}
		contract, ok := spec.Surface(SurfaceDesktop)
		if !ok {
			return DesktopCoverageReport{}, fmt.Errorf("operation %s has no Desktop surface contract", spec.ID)
		}
		mode := DesktopModeNormal
		state := DesktopCoverageGap
		reason := "Typed Desktop resource/action/screen/test proof is not yet certified."
		if spec.Audience == AudienceAgent || spec.Audience == AudienceProtocol {
			mode, state, route = DesktopModeInternal, DesktopCoverageExempt, ""
			reason = "Agent-only or protocol-only capability; not a human Desktop management action."
		} else if isDesktopDeveloperOperation(spec.ID) {
			mode = DesktopModeDeveloper
			reason = "Developer-only operation; gated typed Desktop entry point is not yet certified."
		}
		if contract.State == SurfaceExempt && state != DesktopCoverageExempt {
			state, route = DesktopCoverageExempt, ""
			reason = "Canonical Desktop surface exemption: " + contract.Reason
		}
		if state == DesktopCoverageGap && contract.State != SurfacePlanned && contract.State != SurfaceRequired {
			return DesktopCoverageReport{}, fmt.Errorf("operation %s has unexpected inactive Desktop state %s", spec.ID, contract.State)
		}
		row := DesktopCoverageRow{
			Operation: spec.ID, ResourceKind: domain, CanonicalOwner: owner,
			Kind: spec.Kind, Audience: spec.Audience, Authorization: spec.Authorization,
			Risk: spec.Risk, Confirmation: spec.Confirmation, Effects: spec.Effects,
			CLIBinding: spec.CLI, MCPTools: append([]string{}, spec.MCPTools...),
			DesktopContract: contract, State: state, Mode: mode, Route: route,
			ResourceScope:  "unverified; canonical Go/native owner must define binding",
			Availability:   "unverified; online/offline/unsupported owner evidence required",
			TypedInput:     "unverified; no typed Desktop action proof",
			TypedOutput:    "unverified; no terminal result proof",
			Preconditions:  "unverified; owner authorization and state guards required",
			Progress:       "unverified; owner operation receipt required",
			SourceEvidence: "internal/capability (canonical Go operation and surface registries)",
			Reason:         reason,
		}
		switch spec.ID {
		case ActivityCancel:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Desktop target/run/session and exact active tool call in the selected workspace"
				row.Availability = "Go runtime active-tool-call registry authorizes cancellation; missing, finished and foreign-workspace calls fail closed"
				row.TypedInput = "activity.cancel {call_id:string,workspace_id:string} with confirmed:true from the Activity detail confirmation"
				row.TypedOutput = "Go cancellation receipt {call_id,state:cancellation_requested,accepted:true}, not terminal completion"
				row.Preconditions = "Live Desktop target generation, explicit operator confirmation and Go workspace/call identity match; eligibility comes from activity.view"
				row.Progress = "Accepted cancellation request followed by refreshed canonical Activity detail and eventual tool finish; no agent cancellation"
				row.SourceEvidence = "internal/application/remote_operator.go; internal/app/bootstrap.go; internal/runtime/desktoptransport/operations.go; desktop/src/operator/activity/index.tsx; desktop/src/operator/activity/event-detail.tsx"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/activity_cancel_socket_test.go#TestDesktopActivityCancelAuthenticatedSocketFencesWorkspaceAndGeneration",
					"internal/runtime/desktoptransport/activity_cancel_contract_test.go#TestDesktopActivityCancelRequiresConfirmationAndScopedRuntimeResult",
					"internal/application/activity_cancel_test.go#TestActivityViewExposesOnlyActiveWorkspaceCancellationEligibility",
					"desktop/src/operator/activity/activity-cancel.test.tsx#requires explicit backend eligibility and an operator confirmation",
					"desktop/src/operator/activity/activity-cancel.test.tsx#binds activity.cancel to the selected target, generation, run and event workspace",
				}
				row.Reason = "Go runtime cancellation and authenticated Desktop invoke are workspace and generation fenced, user-confirmed, and expose a nonterminal receipt with matching UI binding checks."
			}
		case ActivityView:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Go Desktop target/run/session, explicit workspace_id and matching canonical tool call_id"
				row.Availability = "Go activity Stream owns recorded tool call details; missing or foreign workspace records return not_found without leaking record presence"
				row.TypedInput = "activity.view {call_id:string,workspace_id:string} from selected Activity workspace"
				row.TypedOutput = "Go PublicToolCallDetail sanitized request, response and diagnostic or coded denial"
				row.Preconditions = "Bound Desktop Activity inspector with selected workspace and current target/generation/run; Go authorizes workspace under detail lock"
				row.Progress = "Go-owned public call detail or invalid_argument/not_found, stale UI result discarded after workspace/run change"
				row.SourceEvidence = "internal/application/remote_operator.go; internal/runtime/activity/stream.go; desktop/src/operator/activity/index.tsx; desktop/src/operator/activity/event-detail.tsx"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/activity_read_contract_test.go#TestDesktopActivityAuthenticatedReadRejectsForeignAndInvalidInputs",
					"internal/application/activity_view_test.go#TestActivityViewReturnsCanonicalRequestArgumentsAndResponse",
					"desktop/src/operator/activity/activity-read-contract.test.tsx#filters foreign workspace events and reads selected canonical call detail with runtime binding",
					"desktop/src/operator/activity/activity-read-contract.test.tsx#discards a late detail from a replaced run instead of displaying its payload",
				}
				row.Reason = "Canonical Go Activity view now requires workspace_id and authorizes exact record ownership before public projection; real Desktop socket and typed Activity pane regressions prove denial and stale-run fencing."
			}
		case TelemetryEnable, TelemetryDisable:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated current Go Desktop runtime target/run/session and persisted telemetry preference only"
				row.Availability = "Go TelemetryService SettingService local state; effective environment override and endpoint availability stay explicit"
				row.TypedInput = string(spec.ID) + " {} from first-class Runtime Observability toggle"
				row.TypedOutput = "Go TelemetryStatus with persisted_enabled, effective_enabled, source and override evidence"
				row.Preconditions = "Bound operator runtime and explicit setting action; typed local setting persistence with status readback, no exporter bootstrapping"
				row.Progress = "Persisted Go setting and observed readback, not a speculative native confirmation or telemetry network success"
				row.SourceEvidence = "internal/application/telemetry.go; internal/application/settings_operations.go; desktop/src/operator/runtime-observability-model.ts; desktop/src/operator/runtime-observability.tsx"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/telemetry_persisted_mutation_contract_test.go#TestDesktopTelemetryMutationAuthenticatedPersistedOwner",
					"internal/application/telemetry_confirmation_contract_test.go#TestTelemetryMutationsConfirmPersistedPreferenceThroughGoReadback",
					"desktop/src/operator/runtime-observability-model.test.ts#requires persisted Go readback and respects an effective environment override",
					"desktop/src/operator/runtime-observability-model.test.ts#rejects unverified telemetry acknowledgements and readbacks",
				}
				row.Reason = "Go Desktop authenticated Unix socket proves persisted telemetry setting transitions, structured owner readback and override distinction; first-class Observability UI rechecks persisted state."
			}
		case LogsRead:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Go Desktop target/run/session; exact current-run journal events only, no foreign-run or all-session scope"
				row.Availability = "Canonical Go runtime event journal, with explicit unavailable/error for missing owner; bounded cursor pagination without a synthetic connected state"
				row.TypedInput = "logs.read {limit?:bounded,cursor?:string}; all and foreign-session requests rejected by authenticated Go transport"
				row.TypedOutput = "Go public Event[] with capped payload, has_more and owner-authored next_cursor, no private fields or raw secret messages"
				row.Preconditions = "First-class Activity log inspector requires current authenticated target/generation/run; Go validates cursor, selected run and public visibility before dispatch"
				row.Progress = "Go journal read-only page or coded error; late results from previous runtime are discarded, never promoted to stream/follow"
				row.SourceEvidence = "desktop/src/operator/activity/logs-inspector.tsx; desktop/src/operator/activity/logs-read-client.ts; internal/runtime/desktoptransport/logs.go; internal/runtime/desktoptransport/server.go"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/logs_read_safety_test.go#TestDesktopLogsReadAuthenticatedCurrentRunAndBoundedProjection",
					"desktop/src/operator/activity/logs-read-safety.test.tsx#dispatches only authenticated current-target/run reads and shows bounded path metadata",
					"desktop/src/operator/activity/logs-read-safety.test.tsx#fails closed on foreign runs and malformed Go projections",
					"desktop/src/operator/activity/logs-read-safety.test.tsx#paginates older records and never retains a stale runtime response",
				}
				row.Reason = "Verified authenticated Go Desktop socket journal read and first-class run-bound Activity inspector prove current-run bounded redacted pages; logs.path, logs.follow and logs.clear require separate proof."
			}
		case ProcessList, ProcessView:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Go Desktop target/run/session and exact Go-registered workspace, process ID for detail"
				row.Availability = "Go ProcessManager owns current workspace process inventory; missing/foreign process is a coded denial or empty own-workspace list"
				row.Preconditions = "Bound first-class Desktop Activity process pane, selected valid Go workspace and current runtime; detail requires exact process identity"
				row.Progress = "Go-authored ProcessInfo[] or exact ProcessInfo reflecting bounded live/finished state, not guessed native process readiness"
				row.SourceEvidence = "internal/application/remote_operator.go; internal/runtime/shell/process.go; desktop/src/operator/activity/domain-client.ts; desktop/src/operator/activity/domain-panel.tsx"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/process_read_fence_contract_test.go#TestAuthenticatedDesktopProcessReadWorkspaceFence",
					"desktop/src/operator/activity/domain-client.test.ts#rejects unbound sessions, invalid limits and cross-workspace lists or details",
					"desktop/src/operator/activity/domain-panel.test.tsx#requires selected workspace/run before dispatching queries",
				}
				if spec.ID == ProcessList {
					row.TypedInput = "process.list {workspace_id:string} from Go workspace"
					row.TypedOutput = "Go ProcessInfo[] only for supplied workspace"
				} else {
					row.TypedInput = "process.view {workspace_id:string,id:string} for a selected Go process"
					row.TypedOutput = "Exact Go ProcessInfo or not-found/foreign-workspace denial"
				}
				row.Reason = "Real authenticated Go Desktop socket proves owned and foreign workspace process list/detail, invalid-ID refusal and identity-correlated replies, backed by first-class typed Activity pane."
			}
		case HealthRead, NetworkInterfacesList, VersionAbout, TelemetryShow:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated current Desktop Go runtime target/run/session and operator-only local diagnostic projections"
				row.Availability = "Go application owner returns explicit available/read-only health, network, version or telemetry policy without starting an external service"
				row.Preconditions = "Current bound Desktop target, generation and RunID; first-class Runtime diagnostics/observability actions require explicit inspection and clear state on replacement"
				row.Progress = "Go-authoritative read-only health, version, network or telemetry projection, with invalid/forged and stale run denied before owner dispatch"
				row.SourceEvidence = "desktop/src/operator/runtime-diagnostics.tsx; desktop/src/operator/runtime-diagnostics-model.ts; desktop/src/operator/runtime-observability.tsx; desktop/src/operator/runtime-observability-model.ts; internal/application/remote_operator.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/runtime_reads_transport_test.go#TestDesktopRuntimeReadsAuthenticatedGoOwners",
					"internal/runtime/desktoptransport/runtime_reads_transport_test.go#TestDesktopRuntimeReadsRejectUnauthenticatedAndStaleRuns",
					"desktop/src/operator/runtime-reads.test.tsx#requires explicit interaction and projects health.read, version.about and network.interfaces.list",
					"desktop/src/operator/runtime-reads.test.tsx#disables runtime reads offline and rejects forged or malformed Go payloads",
					"desktop/src/operator/runtime-reads.test.tsx#discards late health.read results after target and run replacement",
					"desktop/src/operator/runtime-reads.test.tsx#exposes telemetry.show only on explicit request and never renders private endpoint or identity",
				}
				switch spec.ID {
				case HealthRead:
					row.TypedInput = "health.read {} on authenticated Go runtime"
					row.TypedOutput = "Go HealthStatus {ok:boolean}, never inferred from Desktop native attachment"
				case NetworkInterfacesList:
					row.TypedInput = "network.interfaces.list {} on selected runtime"
					row.TypedOutput = "Go Interface[] with typed network-interface/address scope, no private credential"
				case VersionAbout:
					row.TypedInput = "version.about {} on current Go owner"
					row.TypedOutput = "Go version.about sanitized version/build/runtime availability metadata"
				case TelemetryShow:
					row.TypedInput = "telemetry.show {} from current Go runtime"
					row.TypedOutput = "Go TelemetryStatus with configured/source and telemetry policy, no identity or endpoint host"
				}
				row.Reason = "Real authenticated Go Desktop socket with forged-envelope and stale-session negatives plus first-class Runtime inspection verifies deliberate safe read-only diagnostics and telemetry provenance."
			}
		case UpstreamServerTools:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Go Desktop target/run/session and selected configured upstream MCP server ID"
				row.Availability = "Canonical Go upstream manager distinguishes offline/disabled/error from tools-ready; tool discovery is explicit, cached until requested refresh"
				row.Preconditions = "Bound first-class Desktop Upstream inspector with exact selected server ID; invalid/disabled/unbound requests do not reach any upstream client"
				row.Progress = "Go-owned tool catalog with exact server/proxied names and verified cached/refreshed observations; never a fabricated ready count"
				row.SourceEvidence = "desktop/src/operator/upstream/index.tsx; desktop/src/operator/upstream/model.ts; internal/application/upstream.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/upstream_tools_authenticated_test.go#TestDesktopUpstreamToolsAuthenticatedOfflineCatalog",
					"desktop/src/operator/upstream/tools-read-contract.test.tsx#refuses an unbound or stale session before any IPC",
					"desktop/src/operator/upstream/tools-read-contract.test.tsx#rejects a wrong server ID in a Go tools payload",
					"desktop/src/operator/upstream/tools-read-contract.test.tsx#distinguishes configured from tools-ready and sends authenticated refresh only on request",
					"desktop/src/operator/upstream/tools-read-contract.test.tsx#displays a verified synthetic catalog only for the selected ID",
				}
				row.TypedInput = "upstream.server.tools {id:string,refresh?:boolean} selected from Go upstream inventory"
				row.TypedOutput = "Go UpstreamToolsView with exact server ID, discovered Tool[] and proxied tool names, or owner denial"
				row.Reason = "Offline synthetic upstream fixture exercised through authenticated Go Unix Desktop transport and first-class Upstream inspector with explicit refresh, foreign-run rejection and no live network access."
			}
		case SkillInventoryInfo, SkillRemove:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Desktop target/run/session and Go-registered workspace with a canonical named local skill"
				row.Availability = "Go SkillManagementService resolves managed/unmanaged workspace skill provenance without remote package installation"
				row.Preconditions = "Bound operator session with selected workspace and skill name; Go rejects path traversal, conflicting scopes and missing/foreign workspace; removal requires native confirmation"
				row.Progress = "Go-owned SkillView detail or terminal SkillRemoveResult, with path/availability rechecked after removal"
				row.SourceEvidence = "desktop/src/operator/prompt-manager/skills.tsx; internal/application/skills.go; internal/runtime/desktoptransport/operations.go; internal/workspace/workspace.go"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/skill_authenticated_transport_test.go#TestDesktopSkillInformationAndRemovalAuthenticatedSocket",
					"internal/runtime/desktoptransport/skill_inventory_read_test.go#TestDesktopSkillInformationScopeAndRemovalAuthorization",
					"desktop/src/operator/prompt-manager/skill-read.test.tsx#loads skill.inventory.info through the authenticated selected workspace and respects unmanaged action permissions",
					"desktop/src/operator/prompt-manager/skill-read.test.tsx#does not grant removal when Go rejects inspection or the runtime binding is missing",
					"desktop/src/operator/prompt-manager/skill-read.test.tsx#sends skill.remove only after explicit human confirmation and surfaces Go denial",
				}
				if spec.ID == SkillInventoryInfo {
					row.TypedInput = "skill.inventory.info {scope:{workspace_id:string},name:string}"
					row.TypedOutput = "Go SkillView with name, provenance, path, scope and managed/read-only eligibility"
				} else {
					row.TypedInput = "skill.remove {scope:{workspace_id:string},name:string}, confirmed=true"
					row.TypedOutput = "Go SkillRemoveResult with exact removed name and workspace, or coded denial"
				}
				row.Reason = "Real authenticated Go Desktop socket and first-class Prompt Manager verify current-workspace skill inspection, explicit confirmed local removal, and deny foreign/path-shaped or stale requests."
			}
		case CompletionCurrent, CompletionDoctor, CompletionList, CompletionView, CompletionFeed:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Go Desktop target/run/session, registered workspace ID and canonical completion record identity"
				row.Availability = "Go completion owner and registered workspace service, including explicit healthy, missing, unavailable and blocked states"
				row.Preconditions = "First-class Desktop Agents completion panel requires current target/generation/run/workspace and validates record ID, owner scope and bounded limits"
				row.Progress = "Go-persisted current/latest/doctor/history/feed record and sequence, or coded denied/missing result without a fabricated terminal completion"
				row.SourceEvidence = "desktop/src/operator/activity/domain-panel.tsx; desktop/src/operator/activity/domain-client.ts; internal/application/remote_operator.go; internal/history/completion/service.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/completion_read_transport_test.go#TestDesktopCompletionAuthenticatedScopedReadAndBoundedHistory",
					"desktop/src/operator/agents/completion-read-contract.test.tsx#routes all five Go completion operations through the authenticated runtime binding",
					"desktop/src/operator/agents/completion-read-contract.test.tsx#fails closed on missing run, workspace, target, generation and oversized paging",
					"desktop/src/operator/agents/completion-read-contract.test.tsx#rejects foreign completion records and malformed feed snapshots",
					"desktop/src/operator/agents/completion-read-contract.test.tsx#does not treat denied current completion as an empty terminal result",
				}
				switch spec.ID {
				case CompletionCurrent:
					row.TypedInput = "completion.current {workspace_id:string}"
					row.TypedOutput = "Go completion.Record latest by workspace or coded missing/unavailable"
				case CompletionDoctor:
					row.TypedInput = "completion.doctor {workspace_id:string}"
					row.TypedOutput = "Go completion.Health for workspace with record count and owner diagnostics"
				case CompletionList:
					row.TypedInput = "completion.list {workspace_id:string,limit?:bounded}"
					row.TypedOutput = "Go completion.Record[] ordered bounded history"
				case CompletionView:
					row.TypedInput = "completion.view {workspace_id:string,id:string}"
					row.TypedOutput = "Go completion.Record for exact workspace or denied/not found"
				case CompletionFeed:
					row.TypedInput = "completion.feed {workspace_id:string,limit?:bounded}"
					row.TypedOutput = "Go completion.Snapshot with records and latest sequence"
				}
				row.Reason = "Real authenticated Go Unix Desktop transport and first-class typed Agents completion viewer prove all five reads, bounded history, workspace isolation, stale bindings and denied results without phantom success."
			}
		case RequestGrantRevoke:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated current Desktop target/run/generation, explicit Go request ID plus matching grant workspace"
				row.Availability = "Go review owner revokes only a live runtime session grant; absent, expired and cross-workspace IDs fail without mutation"
				row.TypedInput = "request.grant.revoke {id:string,workspace_id:string}, confirmed=true after first-class reviewer dialog"
				row.TypedOutput = "Go terminal expired ReviewRequest with removed runtime grant, or owner denial without revocation"
				row.Preconditions = "Bound reviewer runtime; nonempty workspace and request IDs; fresh Go grant re-read; native destructive confirmation; Go checks workspace under the same locked revoke"
				row.Progress = "Go-owned terminal grant revocation verified by scoped post-mutation inventory; never inferred from a native ACK"
				row.SourceEvidence = "desktop/src/operator/approvals/decisions.ts; desktop/src/operator/approvals/grants.tsx; desktop/src/operator/client.ts; internal/application/remote_operator.go; internal/approval/review.go; internal/runtime/controlserver/server.go"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/approval_management_contract_test.go#TestDesktopApprovalAuthenticatedGoOwnerAndScopedGrants",
					"desktop/src/operator/approvals/grants-contract.test.tsx#keeps Go-owned runtime grants as explicit, scoped revocation requests",
					"desktop/src/operator/approvals/grants-contract.test.tsx#requires a confirmation dialog for destructive grant revocation",
					"desktop/src/operator/approvals/index.test.tsx#rejects confirmation after target generation changes",
				}
				row.Reason = "Bound first-class Desktop reviewer revocation now checks target, request and workspace atomically inside Go approval manager before mutation; cross-workspace and unconfirmed attempts preserve the live grant."
			}
		case RuntimeStatusSync:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Desktop target/run/generation, Go operator principal, workspace and bounded status-target grant"
				row.Availability = "Go status-sync hub bound to active runtime and signed cursor; unavailable/replaced run is denied"
				row.TypedInput = "runtime.status.sync {target?:string,targets?:string[],workspace_id?:string,since?:signedCursor,page_after?:string,wait_ms?:bounded}"
				row.TypedOutput = "Go schema-versioned status full/delta page with signed cursor, revision, tombstones and resync_required"
				row.Preconditions = "Rust native gateway verifies target/run/generation; Go scope enforces principal/workspace and private control credential remains server-side"
				row.Progress = "Canonical Go full or delta result, atomic page assembly, bounded long poll and explicit resync or not-found denial"
				row.SourceEvidence = "internal/runtime/desktoptransport/desktop_status_sync.go; desktop/src/runtime/runtime-client.ts; desktop/src/runtime/status-store.ts; desktop/src/runtime/status-sync.ts"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/desktop_status_sync_test.go#TestDesktopStatusSyncBoundSnapshotDeltaResyncAndDenials",
					"internal/runtime/desktoptransport/desktop_status_sync_test.go#TestDesktopStatusSyncAllTargetPaginationPreservesSignedCursorAndGrant",
					"internal/runtime/desktoptransport/desktop_status_sync_test.go#TestDesktopStatusSyncFailsClosedOnAuthorityAndBackpressure",
					"desktop/src/runtime/status-sync.test.ts#uses the sole native operation gateway with target, run and generation fencing",
					"desktop/src/runtime/status-store.test.ts#assembles full pages atomically before publishing a revision, then merges delta/removals",
					"desktop/src/runtime/status-store.test.ts#fails closed on page conflicts, transport loss and late previous-session results",
				}
				row.Reason = "First-class shared Desktop RuntimeStatusStore and authenticated Go status hub preserve current principal/run, signed pagination, workspace authorization and terminal freshness without invented native readiness."
			}
		case RequestExplainStatus, RequestExplanationView:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Go reviewer runtime target/run/generation, with request ID binding for explanation detail"
				row.Availability = "Go-owned explanation mode, provider readiness and persisted per-request explanation state; offline and unavailable are explicit"
				row.Preconditions = "Bound Desktop reviewer session; explanation pane uses current inspected Go request and rejects mismatched request identity"
				row.Progress = "Read-only Go explanation status or per-request explanation state, not an approval or fabricated provider success"
				row.SourceEvidence = "desktop/src/operator/approvals/explanation.tsx; desktop/src/operator/approvals/inspector.tsx; desktop/src/operator/client.ts; internal/application/approval_explain.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/approval_management_contract_test.go#TestDesktopApprovalAuthenticatedGoOwnerAndScopedGrants",
					"desktop/src/operator/approvals/explanation.test.tsx#shows actual Go explanation result and never equates an explanation with approval",
					"desktop/src/operator/approvals/explanation.test.tsx#keeps explanation trigger disabled when Go marks provider unavailable",
					"desktop/src/operator/approvals/explanation.test.tsx#rejects wrong request identity and discards stale results from another run",
				}
				if spec.ID == RequestExplainStatus {
					row.TypedInput = "request.explain.status {} for current Go reviewer runtime"
					row.TypedOutput = "Go ApprovalExplainStatus with mode, available/configured and explicit readiness"
				} else {
					row.TypedInput = "request.explanation.view {id:string} selected from current Go request"
					row.TypedOutput = "Go ApprovalExplanationResult with request_id, state, attempt, advisory result or failure"
				}
				row.Reason = "Authenticated Go reviewer response and first-class Desktop explanation pane preserve identity, readiness and advisory-only state."
			}
		case RequestApprove, RequestDeny:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated current Go reviewer target/run/generation, Go request identity and registered workspace"
				row.Availability = "Go review owner requires a pending unexpired request and rejects resolved/deadline-expired requests"
				row.Preconditions = "First-class Desktop confirmation dialog, native confirmed=true, current Go request re-read and matching runtime/workspace/eligibility"
				row.Progress = "Go-authored terminal approved or denied request; one decision only, with explicit reviewer grant validation"
				row.SourceEvidence = "desktop/src/operator/approvals/decisions.ts; desktop/src/operator/approvals/confirmation.tsx; desktop/src/operator/client.ts; internal/application/remote_operator.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/approval_management_contract_test.go#TestDesktopApprovalAuthenticatedGoOwnerAndScopedGrants",
					"internal/runtime/desktoptransport/approval_confirmation_gate_test.go#TestDesktopReviewerDecisionsRequireNativeConfirmation",
					"desktop/src/operator/approvals/index.test.tsx#revalidates the Go request before a native approval and blocks a changed deadline",
					"desktop/src/operator/approvals/index.test.tsx#rejects confirmation after target generation changes",
					"desktop/src/operator/approvals/index.test.tsx#submits one decision while an approval response is in flight",
				}
				if spec.ID == RequestApprove {
					row.TypedInput = "request.approve {id:string,reason?:string,allow_similar?:boolean}, confirmed=true"
					row.TypedOutput = "Go terminal approved ReviewRequest, optional permission-scoped temporary grant when Go policy permits"
				} else {
					row.TypedInput = "request.deny {id:string,reason?:string}, confirmed=true"
					row.TypedOutput = "Go terminal denied ReviewRequest, no grant"
				}
				row.Reason = "Authenticated Go approval lifecycle proves approved/denied terminal transitions; Desktop dialog plus native ConfirmationReview check prevents unconfirmed dispatch and revalidates identity/deadline."
			}
		case RequestList, RequestView, RequestGrantList:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Current authenticated Desktop target/run/generation and Go reviewer request/grant workspace scope"
				row.Availability = "Canonical Go approvals manager returns available pending requests or scoped grants; absent/deadline-expired resources do not become approvable"
				row.Preconditions = "Authorized reviewer/operator binding, active runtime session and Go-owned workspace/request identities"
				row.Progress = "Bound read-only Go request/grant inventory or typed denial; no implied approval, explanation or grant mutation"
				row.SourceEvidence = "desktop/src/operator/approvals/index.tsx; desktop/src/operator/approvals/data.ts; internal/application/remote_operator.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/approval_management_contract_test.go#TestDesktopApprovalAuthenticatedGoOwnerAndScopedGrants",
					"desktop/src/operator/approvals/index.test.tsx#does not expose queued requests or grants from a previous runtime",
					"desktop/src/operator/approvals/index.test.tsx#retries a failed deep-linked inspection without changing the runtime binding",
				}
				switch spec.ID {
				case RequestList:
					row.TypedInput = "request.list {workspace_id?:string} with selected reviewer scope"
					row.TypedOutput = "Go ReviewRequest[] bounded, including request IDs, deadline, eligibility"
				case RequestView:
					row.TypedInput = "request.view {id:string} selected from Go reviewer inventory"
					row.TypedOutput = "Go scoped ReviewRequest or coded missing/expired request error"
				case RequestGrantList:
					row.TypedInput = "request.grant.list {workspace_id?:string} from current target"
					row.TypedOutput = "Go TemporaryGrant[] filtered by workspace and expiry"
				}
				row.Reason = "Read-only Go-owned approval and grant resources are rendered in first-class bound Desktop reviewer panes; mutation and cross-workspace revocation remain separate gaps."
			}
		case UpstreamServerStatus, UpstreamAuthStatus:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Current authenticated Go runtime and selected upstream MCP server ID"
				row.Availability = "Go upstream owner returns explicit disabled/unconfigured/offline state without network discovery or OAuth login"
				row.Preconditions = "Bound Desktop operator session, owner server identity; invalid/missing IDs fail closed"
				row.Progress = "Canonical Go server/authorization status or unavailable result, never a fabricated connected state"
				row.SourceEvidence = "desktop/src/operator/upstream/index.tsx; desktop/src/operator/upstream/model.ts; internal/application/upstream.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/upstream_status_contract_test.go#TestDesktopUpstreamInspectionAndOAuthOfflineOwner",
					"desktop/src/operator/upstream/inspection-owner.test.tsx#presents disabled status without implying Live and never discovers tools automatically",
					"desktop/src/operator/upstream/inspection-owner.test.tsx#exposes a first-class OAuth state without starting a browser or fabricating an authorization",
				}
				if spec.ID == UpstreamServerStatus {
					row.TypedInput = "upstream.server.status {id:string,refresh:false} selected by Go inventory"
					row.TypedOutput = "Go UpstreamStatus with disabled/connected/error flags"
				} else {
					row.TypedInput = "upstream.server.auth.status {id:string} without OAuth session initiation"
					row.TypedOutput = "Go UpstreamAuthStatus including configured, authorized and expiry state without credentials"
				}
				row.Reason = "First-class Desktop upstream server inspector and authenticated Go socket prove scoped offline/authorization status without claiming external connection or OAuth completion."
			}
		case ManagedAgentList, ManagedAgentGet, ManagedAgentSpawn, ManagedAgentSend, ManagedAgentWait, ManagedAgentCancel:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Current authenticated Go runtime target/run/generation, managed-agent ID and explicit registered workspace"
				row.Availability = "Go ManagedAgentService with bounded backend readiness; no live external LLM provider or fabricated terminal completion"
				row.Preconditions = "Bound operator runtime session; workspace identity and agent state validated by Go; cancellation needs visible confirmation and native confirmed=true"
				row.Progress = "Go canonical managed-agent lifecycle state/revision or coded denial; idle, cancelled and unavailable remain distinct"
				row.SourceEvidence = "desktop/src/operator/agents/index.tsx; desktop/src/operator/agents/actions.ts; desktop/src/operator/client.ts; internal/application/managed_agents.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/agent_management_lifecycle_test.go#TestDesktopManagedAgentAuthenticatedOfflineLifecycle",
					"desktop/src/operator/agents/managed-agent-lifecycle.test.tsx#reads canonical detail, waits on an observed revision, and sends only an idle follow-up",
					"desktop/src/operator/agents/index.test.tsx#discards in-flight list responses after a runtime binding switch",
					"desktop/src/operator/agents/index.test.tsx#submits a cancellation to the bound Go runtime only after confirmation",
				}
				switch spec.ID {
				case ManagedAgentList:
					row.TypedInput = "managed-agent.list {workspace_id:string} with current Go runtime binding"
					row.TypedOutput = "Go AgentSnapshot[] scoped to workspace and bounded UI row list"
				case ManagedAgentGet:
					row.TypedInput = "managed-agent.get {agent_id:string}"
					row.TypedOutput = "Go AgentSnapshot or not-found, with current revision and lifecycle"
				case ManagedAgentSpawn:
					row.TypedInput = "managed-agent.spawn {workspace_id:string,prompt:string} from explicit Desktop action"
					row.TypedOutput = "Go AgentSnapshot created by registered deterministic backend or coded unavailable result"
				case ManagedAgentSend:
					row.TypedInput = "managed-agent.send {agent_id:string,message:string} only after Go-confirmed idle"
					row.TypedOutput = "Go-owned agent follow-up state or terminal-agent rejection"
				case ManagedAgentWait:
					row.TypedInput = "managed-agent.wait {agent_id:string,after_revision:uint64,timeout_ms:bounded}"
					row.TypedOutput = "Go AgentSnapshot with changed revision or coded timeout"
				case ManagedAgentCancel:
					row.TypedInput = "managed-agent.cancel {agent_id:string}, confirmed=true after current-target dialog"
					row.TypedOutput = "Go cancelled AgentSnapshot, no late follow-up accepted"
				}
				row.Reason = "Real authenticated Desktop Go socket, offline managed-agent owner lifecycle and first-class source/run-fenced React UI verify state and cancellation without external provider inference."
			}
		case LLMProviderList, LLMProviderGet:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated current Desktop runtime target/run/generation, canonical configured LLM provider ID"
				row.Availability = "Go provider owner list/detail returns stored provider metadata without contacting external LLM providers"
				row.Preconditions = "Current operator binding, selected configured provider ID, no secret reveal and fail-closed missing/duplicate/foreign IDs"
				row.Progress = "Go-owned provider list/detail or coded not-found/denied result; never status-derived invented providers"
				row.SourceEvidence = "desktop/src/operator/llm/index.tsx; desktop/src/operator/llm/model.ts; internal/application/llm_providers.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/llm_provider_reads_contract_test.go#TestDesktopLLMProviderReadsAuthenticatedAndRedacted",
					"desktop/src/operator/llm/provider-reads.test.tsx#uses authenticated canonical provider list and detail, not status inventory",
					"desktop/src/operator/llm/provider-reads.test.tsx#rejects missing, foreign, malformed and duplicated provider reads",
				}
				if spec.ID == LLMProviderList {
					row.TypedInput = "llm.provider.list {} for Go-owned runtime provider inventory"
					row.TypedOutput = "Go LLMProviderResult[] redacted canonical provider metadata"
				} else {
					row.TypedInput = "llm.provider.get {id:string} selected from Go owner inventory"
					row.TypedOutput = "Go redacted LLMProviderResult or coded not-found"
				}
				row.Reason = "Dedicated Desktop LLM provider list/detail UI and authenticated Go socket prove first-class reads without rendering secret credentials."
			}
		case IntegrationTypeSafeEnable, IntegrationTypeSafeDisable:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Bound Go runtime target/run/generation and canonical TypeSafe configuration"
				row.Availability = "Offline Go owner mutates enabled flag, preserving explicit disabled versus configured/not-ready distinctions"
				row.Preconditions = "Authenticated operator session, native confirmed=true and strictly empty typed payload; no provider probes or secret changes"
				row.Progress = "Go-authoritative persisted TypeSafeStatus with enabled, model and credential-configured flags, without treating no-key as ready"
				row.SourceEvidence = "desktop/src/operator/integrations/model.ts; desktop/src/operator/integrations/index.tsx; internal/application/typesafe.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/integration_mutations_contract_test.go#TestDesktopTypeSafeMutationsAreConfirmedPersistedAndOffline",
					"desktop/src/operator/integrations/confirmed-typesafe-mutation.test.ts#requests both mutations with confirmation and preserves the Go status distinction",
					"desktop/src/operator/integrations/confirmed-typesafe-mutation.test.ts#rejects invalid Go status and propagates denied mutations instead of implying success",
				}
				if spec.ID == IntegrationTypeSafeEnable {
					row.TypedInput = "integration.typesafe.enable {}, confirmed=true"
				} else {
					row.TypedInput = "integration.typesafe.disable {}, confirmed=true"
				}
				row.TypedOutput = "Go TypeSafeStatus with persisted enabled and source-specific offline/misconfigured state"
				row.Reason = "Explicit current-session Desktop TypeSafe mutation, native confirmation and strict input shape backed by authenticated offline Go owner state persistence are verified."
			}
		case ProjectContextRead, IntegrationCodeGraphWorkspaceStatus,
			IntegrationCodeGraphWorkspaceInit, IntegrationCodeGraphWorkspaceSync:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Go runtime target/run/generation, selected registered workspace and canonical contained project subdirectory"
				row.Availability = "Bound Go workspace/project context owner; missing or foreign workspaces, escaping paths and disabled/nonverified CodeGraph executables are unavailable"
				row.Preconditions = "Current operator runtime session, Go workspace identity/path containment, and explicit Desktop dialog plus native confirmed=true for index mutation"
				row.Progress = "Go-authored workspace-scoped context snapshot or real index status/mutation receipt, with post-action terminal read for freshness"
				row.SourceEvidence = "desktop/src/workspace-management/client.ts; desktop/src/workspace-management/context-controls.tsx; desktop/src/workspace-management/codegraph.tsx; internal/application/operator_views.go; internal/application/codegraph.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"internal/runtime/desktoptransport/workspace_context_contract_test.go#TestDesktopProjectContextAndWorkspaceCodeGraphAuthenticatedLifecycle",
					"desktop/src/workspace-management/client.test.ts#binds workspace CodeGraph status and mutations to the exact Go project and run",
					"desktop/src/workspace-management/client.test.ts#fails closed on CodeGraph action without a complete target/run/generation binding",
					"desktop/src/workspace-management/context-codegraph-contract.test.tsx#rejects a changed project before sync without dispatching the operation",
				}
				switch spec.ID {
				case ProjectContextRead:
					row.TypedInput = "project.context.read {WorkspaceID:string,Options:bounded ProjectContextOptions} through checksummed Desktop read transfer"
					row.TypedOutput = "Go ProjectContextResult with workspace ID, summary, explicit budget/truncation and integration diagnostics"
					row.TestEvidence = append(row.TestEvidence,
						"desktop/src/workspace-management/context-codegraph-contract.test.tsx#shows Go context truncation and diagnostics without representing the snapshot as complete",
						"desktop/src/workspace-management/context-codegraph-contract.test.tsx#refuses invalid context limits before dispatching a context transfer",
						"desktop/src/workspace-management/client.test.ts#rejects a mismatched checksum and cancels the transfer")
					row.Reason = "Canonical Go parameterized workspace-context read, authenticated transfer and explicit checksum/truncation/containment denials are proven."
				case IntegrationCodeGraphWorkspaceStatus:
					row.TypedInput = "integration.codegraph.workspace.status {workspace_id:string,path?:string}"
					row.TypedOutput = "Go WorkspaceCodeGraphStatus with canonical workspace/project path, index state, freshness, verified executable eligibility"
					row.TestEvidence = append(row.TestEvidence,
						"desktop/src/workspace-management/context-codegraph-contract.test.tsx#invalidates a stale status when the project subdirectory changes")
					row.Reason = "Go-authored per-project index metadata remains separate from global CodeGraph availability and is refreshed for selected workspace."
				case IntegrationCodeGraphWorkspaceInit:
					row.TypedInput = "integration.codegraph.workspace.init {workspace_id:string,path?:string}, confirmed=true"
					row.TypedOutput = "Go CodeGraphWorkspaceActionResult with persisted initialized index and explicit skipped or terminal readiness"
					row.TestEvidence = append(row.TestEvidence,
						"internal/runtime/desktoptransport/codegraph_confirmation_test.go#TestDesktopWorkspaceCodeGraphMutationsRequireNativeConfirmation",
						"desktop/src/workspace-management/codegraph.test.tsx#requires explicit project-impact confirmation and rechecks Go state before init")
					row.Reason = "Explicit Desktop dialog, native confirmation and authenticated Go executable/index commit are verified; disabled/unverified owners fail closed."
				case IntegrationCodeGraphWorkspaceSync:
					row.TypedInput = "integration.codegraph.workspace.sync {workspace_id:string,path?:string}, confirmed=true"
					row.TypedOutput = "Go CodeGraphWorkspaceActionResult with persisted index refresh and verified fresh state or explicit skipped result"
					row.TestEvidence = append(row.TestEvidence,
						"internal/runtime/desktoptransport/codegraph_confirmation_test.go#TestDesktopWorkspaceCodeGraphMutationsRequireNativeConfirmation",
						"desktop/src/workspace-management/context-codegraph-contract.test.tsx#requires explicit sync confirmation, rechecks Go status and preserves typed skipped outcome",
						"desktop/src/workspace-management/context-codegraph-contract.test.tsx#does not claim sync success on a typed result from a different workspace")
					row.Reason = "Go index change and filesystem freshness are verified by authenticated transport plus UI preflight/re-read; acknowledgment alone never becomes terminal success."
				}
			}
		case PromptList:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Go runtime target/run/generation; global or selected workspace scope"
				row.Availability = "Connected authenticated Go runtime; explicit error when unavailable"
				row.TypedInput = "prompt.list {workspace_id: string}"
				row.TypedOutput = "ScopedPrompt[] with parsed global/workspace definitions"
				row.Preconditions = "Operator authorization and current target/run/generation; selected workspace validated by Go"
				row.Progress = "Bound Go query resolves a validated prompt inventory or an error"
				row.TestEvidence = []string{
					"desktop/src/operator/prompt-manager/manager.test.tsx#keeps global Prompt inherited and explicitly creates workspace override",
					"desktop/src/operator/prompt-manager/manager.test.tsx#guards invalid scope binding before any mutation",
					"internal/runtime/desktoptransport/operations_test.go#TestDesktopPromptListAndRenderedGetWirePayload",
				}
				row.SourceEvidence = "desktop/src/operator/prompt-manager/model.ts; internal/runtime/desktoptransport/operations.go"
				row.Reason = "Scoped Go Prompt list is a dedicated typed Desktop query with run-bound tests."
			}
		case PromptGet:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Go runtime target/run/generation; global or selected workspace scope"
				row.Availability = "Connected authenticated Go runtime; explicit error when unavailable"
				row.TypedInput = "prompt.get {workspace_id: string, name: string, arguments?: Record<string,string>}"
				row.TypedOutput = "Go-rendered validated PromptMessage[] with user/assistant text content"
				row.Preconditions = "Operator authorization and current target/run/generation; Go resolves scope and arguments"
				row.Progress = "Bound Go query resolves rendered messages or a coded failure; no React interpolation"
				row.TestEvidence = []string{
					"desktop/src/operator/prompt-manager/manager.test.tsx#passes supplied required arguments to Go renderer, never interpolates in React",
					"desktop/src/operator/prompt-manager/manager.test.tsx#does not show an old Go preview after selecting another Prompt",
					"internal/runtime/desktoptransport/operations_test.go#TestDesktopPromptListAndRenderedGetWirePayload",
				}
				row.SourceEvidence = "desktop/src/operator/prompt-manager/model.ts; internal/runtime/desktoptransport/operations.go"
				row.Reason = "Scoped Go Prompt rendering and stale-preview rejection have dedicated typed Desktop evidence."
			}
		case SkillInventoryList:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Go target/run/generation; global or explicitly selected workspace Skill scope"
				row.Availability = "Bound connected Go owner and canonical Skill service; missing scope or runtime returns a denial"
				row.TypedInput = "skill.inventory.list {scope: {global?: boolean, workspace_id?: string}}"
				row.TypedOutput = "SkillListResult {effective: boolean, skills: SkillMetadata[]} with managed and read-only provenance"
				row.Preconditions = "Operator authorization, current target/run/generation and Go workspace lookup"
				row.Progress = "Read-only Go inventory response or coded error; no GitHub install, update or probe"
				row.TestEvidence = []string{
					"desktop/src/operator/prompt-manager/manager.test.tsx#shows Go provenance, prevents provider remove, and confirms scoped managed updates",
					"internal/runtime/desktoptransport/operations_test.go#TestDesktopSkillOperatorInventoryAndMutationConfirmation",
				}
				row.SourceEvidence = "desktop/src/operator/prompt-manager/skills.tsx; internal/runtime/desktoptransport/operations.go"
				row.Reason = "Dedicated Skill inventory UI and Go operation transport prove authenticated scoped read-only Skill listing."
			}
		case PromptCreate, PromptUpdate, PromptDelete:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Go target/run/generation; global or selected workspace Prompt owner"
				row.Availability = "Bound Go owner with operator authorization; Go rejects absent workspace and unauthorized global changes"
				row.Preconditions = "Current session binding, scope validation, Go operator authorization, and explicit confirmation for destructive deletion"
				row.Progress = "One Go mutation receipt or coded error; false success, inherited deletion and stale runtime writes are rejected"
				row.SourceEvidence = "desktop/src/operator/prompt-manager/model.ts; desktop/src/operator/prompt-manager/page.tsx; internal/application/prompts.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"desktop/src/operator/prompt-manager/manager.test.tsx#blocks mutation when runtime generation or run binding is unavailable",
					"desktop/src/operator/prompt-manager/manager.test.tsx#rejects failed Go Prompt writes and scoped deletes without success feedback",
					"internal/runtime/desktoptransport/operations_test.go#TestDesktopPromptMutationCanonicalDispatchAndScope",
					"internal/runtime/desktoptransport/operations_test.go#TestDesktopPromptMutationMalformedDenialAndNativeOwner",
				}
				switch spec.ID {
				case PromptCreate:
					row.TypedInput = "prompt.create {scope: global|workspace, workspace_id: string, definition: PromptDefinition}"
					row.TypedOutput = "ScopedPrompt written by the canonical Go Prompt owner"
					row.TestEvidence = append(row.TestEvidence,
						"desktop/src/operator/prompt-manager/manager.test.tsx#creates a global Prompt with the active run, target and generation",
						"desktop/src/operator/prompt-manager/manager.test.tsx#keeps global Prompt inherited and explicitly creates workspace override")
					row.Reason = "Scoped Prompt create has validated Go persistence and Desktop run-bound form, global authorization and inherited override proof."
				case PromptUpdate:
					row.TypedInput = "prompt.update {scope: global|workspace, workspace_id: string, definition: PromptDefinition}"
					row.TypedOutput = "Updated ScopedPrompt from canonical Go owner; denied write never reports success"
					row.TestEvidence = append(row.TestEvidence,
						"desktop/src/operator/prompt-manager/manager.test.tsx#updates an existing workspace Prompt without creating a duplicate")
					row.Reason = "Scoped Prompt update has Go owner authorization, workspace identity and Desktop mutation/error proofs."
				case PromptDelete:
					row.TypedInput = "prompt.delete {scope: global|workspace, workspace_id: string, name: string}; confirmed=true"
					row.TypedOutput = "Go-acknowledged delete receipt {deleted: boolean}"
					row.TestEvidence = append(row.TestEvidence,
						"desktop/src/operator/prompt-manager/manager.test.tsx#denies inherited deletion and requires confirmation before scoped delete")
					row.Reason = "Go-authorized Prompt deletion requires explicit user confirmation and scoped owner checks."
				}
			}
		case DoctorRead, ToolInventoryRead:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Go runtime target/run/generation; no workspace mutation"
				row.Availability = "Only on explicit Desktop request with bound Go control; rejected, unavailable or switched sessions yield no current report"
				row.Preconditions = "Current operator authorization and bound target/run/generation; owner query requires no confirmation"
				row.Progress = "One read-only typed Go response or a coded error, not a background probe or action receipt"
				row.SourceEvidence = "desktop/src/operator/runtime-diagnostics.tsx; desktop/src/operator/runtime-diagnostics-model.ts; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"desktop/src/operator/runtime-diagnostics-model.test.ts#read operations are bound to the current target and do not mutate or create tools",
					"internal/runtime/desktoptransport/operations_test.go#TestDesktopCanonicalReadOwnersAndTypedPayloads",
					"internal/runtime/desktoptransport/operations_test.go#TestDesktopCanonicalReadsRejectMalformedUnauthorizedAndUnavailable",
				}
				if spec.ID == DoctorRead {
					row.TypedInput = "doctor.read {}, with authenticated target/run/generation at native invocation boundary"
					row.TypedOutput = "Sanitized DiagnosticReport {healthy,warnings,errors,checks[]} without raw provider errors or credentials"
					row.TestEvidence = append(row.TestEvidence,
						"desktop/src/operator/runtime-diagnostics.test.tsx#reads Go doctor only on explicit click, bound to target/run/generation",
						"desktop/src/operator/runtime-diagnostics-model.test.ts#restricts doctor output to owner IDs, state, severity and remediation operation names")
					row.Reason = "Explicit Desktop Doctor read, typed Go owner report and fail-closed sanitized projection have reviewed independent test evidence."
				} else {
					row.TypedInput = "tools.inventory.read {}, with authenticated target/run/generation at native invocation boundary"
					row.TypedOutput = "Sanitized ToolEntry[] name/title/description/workspace scope only, no input/output schemas"
					row.TestEvidence = append(row.TestEvidence,
						"desktop/src/operator/runtime-diagnostics.test.tsx#loads the Go tool inventory on demand without showing native tool schemas",
						"desktop/src/operator/runtime-diagnostics-model.test.ts#never returns tool schemas, unbounded error strings or resource internals")
					row.Reason = "Explicit Desktop tool inventory read uses the bound Go owner and sanitized metadata projection, without exposing raw tool schemas."
				}
			}
		case RuntimeServiceList:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Go runtime target/run/generation; local managed control server PID"
				row.Availability = "Bound connected Go runtime; unavailable service catalog or invalid/stale PID rejects the read without partial service data"
				row.TypedInput = "runtime.service.list {}, with native target/run/generation binding and authenticated local GET /services"
				row.TypedOutput = "RuntimeServices {services: safe service IDs[], pidObserved: boolean} after Go response PID validation"
				row.Preconditions = "Current operator authorization and native target/run/generation; control server authentication and validated process ownership"
				row.Progress = "Read-only Go control-server catalog query; success requires matching live PID, otherwise an error without service readiness inference"
				row.TestEvidence = []string{
					"desktop/src/operator/runtime-diagnostics-model.test.ts#reads the authenticated runtime service inventory with only safe identifiers and PID evidence",
					"desktop/src/operator/runtime-diagnostics-model.test.ts#read operations are bound to the current target and do not mutate or create tools",
					"internal/runtime/desktoptransport/operations_test.go#TestDesktopCanonicalReadOwnersAndTypedPayloads",
					"internal/runtime/desktoptransport/operations_test.go#TestDesktopCanonicalReadsRejectMalformedUnauthorizedAndUnavailable",
					"internal/runtime/desktoptransport/service_catalog_transport_test.go#TestDesktopRuntimeServiceListAuthenticatedOwnerTransportAndPID",
					"internal/application/runtime_services_transport_test.go#TestListRuntimeServicesAuthenticatedCatalogAndPID",
					"internal/application/runtime_services_transport_test.go#TestListRuntimeServicesUnavailableReturnsNoCatalog",
					"internal/runtime/controlserver/services_catalog_transport_test.go#TestRuntimeServicesCatalogAuthenticatedLocalReadAndPID",
					"internal/runtime/controlserver/services_catalog_transport_test.go#TestRuntimeServicesCatalogUnavailableIsNotSuccess",
				}
				row.SourceEvidence = "desktop/src/operator/runtime-diagnostics-model.ts; internal/application/runtime.go; internal/runtime/controlserver/server.go; internal/runtime/desktoptransport/operations.go"
				row.Reason = "The canonical Go service-list query has authenticated loopback transport, live PID ownership and safe Desktop projection proof; it does not imply individual service health."
			}
		case StatusOverview:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Current authenticated Go runtime target/run/generation and source-tagged status owner"
				row.Availability = "Go-owned overview differentiates configured vs ready/healthy and returns false for unavailable or offline services"
				row.TypedInput = "status.overview {} from current Desktop runtime observability binding"
				row.TypedOutput = "Go status overview with Telegram, tunnel and notification eligibility flags, no runtime transport token or filesystem root"
				row.Preconditions = "Current authorized operator run binding; switched/stale/foreign runtime replies cannot be presented as current"
				row.Progress = "One canonical Go overview read or coded source failure; no inferred readiness from Desktop/native acknowledgements"
				row.SourceEvidence = "desktop/src/operator/runtime-observability.tsx; desktop/src/operator/runtime-observability-model.ts; internal/application/remote_operator.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"desktop/src/operator/runtime-config-contract.test.ts#loads Go status.overview from the actual observability panel and strips unrelated private fields",
					"desktop/src/operator/runtime-config-contract.test.ts#refuses stale or foreign bindings in visible UI and never reuses the previous run",
					"internal/runtime/desktoptransport/overview_contract_test.go#TestDesktopOverviewAndAboutUseBoundCanonicalGoOwners",
				}
				row.Reason = "Canonical Go owner status transport and first-class run-bound Desktop observability UI prove typed offline/ready distinctions without claiming runtime lifecycle authority."
			}
		case ConfigPath, ConfigSnapshotRead:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Current authenticated Go target/run/generation; local runtime configuration source and presentation-safe settings only"
				row.Availability = "Connected Go configuration owner; missing/invalid state and oversized projections fail closed"
				row.Preconditions = "Current Desktop operator session and source-validated Go data; old-run responses are discarded"
				row.Progress = "Bound Go owner read, or coded denial; no local configuration source fallback"
				row.SourceEvidence = "desktop/src/operator/runtime.tsx; desktop/src/operator/runtime-config-safe-read.ts; internal/application/settings_operations.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"desktop/src/operator/runtime.test.tsx#shows only bounded Go configuration snapshot rows from the current runtime session",
					"desktop/src/operator/runtime.test.tsx#discards an older configuration reply after the inspected runtime changes",
					"internal/runtime/desktoptransport/config_source_snapshot_contract_test.go#TestDesktopConfigurationPathAndSnapshotAuthenticatedOwner",
				}
				switch spec.ID {
				case ConfigPath:
					row.TypedInput = "config.path {} read from current authorized Go runtime session"
					row.TypedOutput = "ConfigSource {exists,format,file}, filename-only without host source path"
					row.Reason = "First-class Runtime Configuration inspector shows Go-owned filename-only source, with authenticated transport and stale-run controls."
				case ConfigSnapshotRead:
					row.TypedInput = "config.snapshot.read {} read from current authorized Go runtime session"
					row.TypedOutput = "Bounded Go ConfigSetting[] {key,label,kind,value,secret,configured} with all secrets redacted"
					row.Reason = "First-class Runtime Configuration inspector renders verified owner settings under bounded scroll; Go and UI reject secret leakage and old-run replies."
				}
			}
		case ConfigList, ConfigGet, ConfigVerify:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Current authenticated Desktop target/run/generation and canonical Go configuration owner"
				row.Availability = "Go-owned current runtime configuration; malformed/unbound requests fail closed and missing settings or invalid verification return errors"
				row.Preconditions = "Authenticated current Desktop operator session and presentation-safe read results"
				row.Progress = "Typed Go setting or verify result, without raw credentials or client-created status"
				row.SourceEvidence = "desktop/src/operator/runtime-security-model.ts; desktop/src/operator/runtime-security.tsx; desktop/src/operator/integrations/model.ts; internal/application/settings_operations.go; internal/application/remote_operator.go; internal/runtime/desktoptransport/operations.go"
				switch spec.ID {
				case ConfigList:
					row.TypedInput = "config.list {Prefix?:string,Query?:string,IncludeCatalog:boolean,Offset:int,Limit:1..8} paginated under bound Desktop run"
					row.TypedOutput = "Go SettingResult[] up to eight FieldSpecs per response, with secrets reduced to configured metadata and filtered canonical keys"
					row.TestEvidence = []string{
						"internal/runtime/desktoptransport/config_inventory_contract_test.go#TestDesktopConfigListAuthenticatedSetupCatalogRedactsSecrets",
						"desktop/src/setup/config-pagination-contract.test.ts#loads a full catalog using bound, 8-item Go pages rather than a single oversized frame",
						"desktop/src/setup/config-pagination-contract.test.ts#fails closed on an unbound session and rejects malformed owner page sizes",
						"desktop/src/setup/client.test.ts#captures the initiating target, generation and run for both read and write",
					}
					row.SourceEvidence = "desktop/src/setup/client.ts; desktop/src/runtime/runtime-client.ts; desktop/src/lib/runtime-client.ts; internal/application/settings_operations.go; internal/runtime/desktoptransport/operations.go"
					row.Reason = "First-class Desktop Setup reads a bounded Go-owned catalog across authenticated run-bound pages; native payload limit and secret projection are verified."
				case ConfigGet:
					row.TypedInput = "config.get {key:integrations.codegraph.enabled,Reveal:false} scoped to current Go owner"
					row.TypedOutput = "SettingResult {spec.key,value} with presentation-safe Go-owned CodeGraph boolean"
					row.TestEvidence = []string{
						"desktop/src/operator/integrations/model.test.ts#uses Go config compare-and-set to toggle global CodeGraph configuration",
						"internal/runtime/desktoptransport/config_get_contract_test.go#TestDesktopCodeGraphConfigGetAuthenticatedPresentation",
						"internal/application/desktop_settings_policy_test.go#TestDesktopGenericSettingsRejectCredentialRevealRotationAndMutation",
					}
					row.Reason = "Read-only canonical CodeGraph setting presentation is authenticated, run-bound and typed; generic Desktop reveal is denied independently of CLI secret tools."
				case ConfigVerify:
					row.TypedInput = "config.verify {} with authenticated current Desktop session"
					row.TypedOutput = "Go VerifyResult with bounded format and verified files or a coded invalid configuration error"
					row.TestEvidence = []string{
						"desktop/src/operator/runtime-config-contract.test.ts#routes the visible verify action to Go without confirmation and exposes only bounded metadata",
						"desktop/src/operator/runtime-config-contract.test.ts#rejects disconnected and unbound config/overview calls before invoking the native operator",
						"internal/runtime/desktoptransport/config_security_contract_test.go#TestDesktopConfigurationVerifyAuthenticatedGoOwner",
					}
					row.Reason = "Dedicated Runtime Security Verify action, bounded output and Go config validation are proven against valid/invalid offline fixtures."
				}
			}
		case AuthStatus, AuthMCPEnable, AuthMCPDisable:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Go runtime target/run/generation, canonical MCP HTTP authentication configuration"
				row.Availability = "Current operator-bound Go auth owner and valid persisted configuration; unsafe policy changes fail closed"
				row.Preconditions = "Native Desktop operator authorization and current runtime session; enable/disable additionally require explicit Desktop confirmation"
				row.Progress = "Canonical Go owner boolean security status or coded denied mutation; no credential hash or raw token leaves Go"
				row.SourceEvidence = "desktop/src/operator/runtime-security.tsx; desktop/src/operator/runtime-security-model.ts; internal/application/auth.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"desktop/src/operator/runtime-security-model.test.ts#projects only boolean Go security evidence",
					"desktop/src/operator/runtime-security.test.tsx#reads only safe status on mount and confirms mutation with current binding",
					"internal/runtime/desktoptransport/auth_security_parity_test.go#TestDesktopAuthStatusAndPolicyAuthenticatedGoOwnerParity",
				}
				switch spec.ID {
				case AuthStatus:
					row.TypedInput = "auth.status {} (extra caller status fields cannot impersonate Go owner)"
					row.TypedOutput = "AuthStatus {mcp_enabled,mcp_configured,mcp_legacy_bearer,cloudflare_enabled,cloudflare_configured,cloudflare_legacy_bearer,unauthenticated_loopback,cleartext_http}"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/runtime-security-model.test.ts#status hydration does not mutate or rotate tokens")
					row.Reason = "Read-only bound Go security posture is projected as boolean-only status with no token/hash leakage."
				case AuthMCPEnable:
					row.TypedInput = "auth.mcp.enable {}, confirmed=true via Desktop security dialog and native operation gate"
					row.TypedOutput = "Go-persisted AuthStatus with mcp_enabled=true and unchanged independent Cloudflare authentication"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/runtime-security-model.test.ts#enforces confirmation on authentication policy and migrations")
					row.Reason = "Explicit confirmed native policy change is authenticated, persisted by Go, and rejects unconfirmed calls."
				case AuthMCPDisable:
					row.TypedInput = "auth.mcp.disable {}, confirmed=true via Desktop security dialog and native operation gate"
					row.TypedOutput = "Go-persisted AuthStatus with mcp_enabled=false, preserving HTTP credential and independent Cloudflare authentication"
					row.Reason = "Go denies unsafe unauthenticated policy changes; Desktop requires explicit confirmation, and Go returns the canonical state."
				}
			}
		case IntegrationRTKStatus, IntegrationRTKEnable, IntegrationRTKDisable, IntegrationCodeGraphStatus,
			IntegrationTypeSafeStatus, IntegrationTypeSafeDoctor, IntegrationCFStatus:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Go target/run/generation and dedicated managed integration owner"
				row.Availability = "Go-owned offline/disabled/unconfigured states are distinct from verified installed or ready; unavailable executable/provider is not presumed available"
				row.Preconditions = "Connected bound Desktop Go operator session; only explicit user action may mutate managed integration config or request TypeSafe diagnostics"
				row.Progress = "Bound canonical Go status, configuration receipt or local diagnostic result; no implicit network probe, install or process spawn"
				row.SourceEvidence = "desktop/src/operator/integrations/index.tsx; desktop/src/operator/integrations/model.ts; internal/application/rtk.go; internal/application/codegraph.go; internal/application/typesafe.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"desktop/src/operator/integrations/model.test.ts#refuses unbound or stale operator sessions and preserves full binding",
					"desktop/src/operator/integrations/index.test.tsx#fails closed offline and never launches probes/installations",
					"internal/runtime/desktoptransport/integrations_contract_test.go#TestDesktopIntegrationsAuthenticatedOfflineGoOwner",
				}
				switch spec.ID {
				case IntegrationRTKStatus:
					row.TypedInput = "integration.rtk.status {} with current runtime binding"
					row.TypedOutput = "Go RTKStatus {enabled,source,version?,verified,managed_installed,...}"
				case IntegrationRTKEnable:
					row.TypedInput = "integration.rtk.enable {}, confirmed=true from explicit management action"
					row.TypedOutput = "Go RTKStatus with persisted enabled flag, separate from executable availability"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/integrations/model.test.ts#invokes RTK enable/install and only CF probe through exact authorized capabilities")
				case IntegrationRTKDisable:
					row.TypedInput = "integration.rtk.disable {}, confirmed=true from explicit management action"
					row.TypedOutput = "Go RTKStatus with disabled configuration and no fabricated readiness"
				case IntegrationCodeGraphStatus:
					row.TypedInput = "integration.codegraph.status {} for global CodeGraph executable resolution"
					row.TypedOutput = "Go CodeGraphStatus with disabled/missing-executable state and separately scoped resolution"
				case IntegrationTypeSafeStatus:
					row.TypedInput = "integration.typesafe.status {} read only"
					row.TypedOutput = "Go TypeSafeStatus {enabled,api_key_configured,state,model,timeout_ms} without secret"
				case IntegrationTypeSafeDoctor:
					row.TypedInput = "integration.typesafe.doctor {probe:false} for local-only diagnostics"
					row.TypedOutput = "Go TypeSafeDoctorResult {status,checks[]} with no remote provider probe"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/integrations/model.test.ts#keeps diagnostics local until the user explicitly requests a provider probe")
				case IntegrationCFStatus:
					row.TypedInput = "integration.cf.status {} read only"
					row.TypedOutput = "Go CFStatus with verified linked Go module and optional live Quick URL or managed connector identity; no executable lifecycle"
				}
				row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/integrations/model.test.ts#projects bounded scalar fields, no paths or credentials", "desktop/src/operator/integrations/model.test.ts#does not convert enabled/configured into ready when canonical Go observation is unknown")
				row.Reason = "Dedicated typed Integrations UI and authenticated offline Go owner transport prove truthful source-scoped status/configuration; probes and installers remain unverified."
			}
		case WorkspaceRegister, WorkspaceRelocate, WorkspaceAccessAdd, WorkspaceAccessRemove, WorkspaceUnregister, WorkspacePurge:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated current Go target/run/generation and explicitly selected registered workspace or project directory"
				row.Availability = "Bound Go workspace owner; invalid path, missing workspace, stale native session and invalid confirmation fail closed"
				row.Preconditions = "Operator session bound to current runtime, Go workspace manager validation and explicit destructive confirmation for purge"
				row.Progress = "One typed persisted Go workspace mutation result or coded error, with no fabricated local registration or deletion"
				row.SourceEvidence = "desktop/src/workspace-management/client.ts; desktop/src/workspace-management/index.tsx; desktop/src/workspace-management/dialogs.tsx; internal/application/workspaces.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"desktop/src/workspace-management/client.test.ts#refuses unbound runtime sessions before native operations",
					"internal/runtime/desktoptransport/workspace_mutations_parity_test.go#TestDesktopWorkspaceMutationsAuthenticatedCanonicalOwnerRoundtrip",
					"internal/runtime/desktoptransport/workspace_reads_transport_test.go#TestDesktopWorkspaceReadsRejectUnauthorizedOrStaleControlBinding",
				}
				switch spec.ID {
				case WorkspaceRegister:
					row.TypedInput = "workspace.register {Path:string} resolved and registered by Go workspace owner"
					row.TypedOutput = "WorkspaceView {id,path,available} with canonical stable registration identity"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/workspace-management/workspace-management.test.tsx#registers a new workspace and refreshes the canonical registry")
					row.Reason = "Typed Desktop registration form, authenticated Go persistence and repeat-idempotent registration are proven."
				case WorkspaceRelocate:
					row.TypedInput = "workspace.relocate {workspace_id:string,path:string,resolution?:string} with Go conflict policy"
					row.TypedOutput = "WorkspaceRelocation {before,after,resolution?}, persisted Go workspace identity/path"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/workspace-management/workspace-management.test.tsx#relocates workspace using the canonical ID, keeps detail route and updates access roots", "desktop/src/workspace-management/workspace-management.test.tsx#requires explicit review before a conflict-resolution relocation")
					row.Reason = "Go-owned relocation with actual moved root and preserved ID, plus Desktop conflict review and exact bound mutation."
				case WorkspaceAccessAdd:
					row.TypedInput = "workspace.access.add {ID:string,Path:string} scoped to registered workspace"
					row.TypedOutput = "WorkspaceView with Go-persisted added allow_dirs[]"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/workspace-management/workspace-management.test.tsx#relocates workspace using the canonical ID, keeps detail route and updates access roots")
					row.Reason = "Workspace Access pane and canonical Go allowed-directory add, including missing-owner denial, are proven."
				case WorkspaceAccessRemove:
					row.TypedInput = "workspace.access.remove {ID:string,Path:string} scoped to registered workspace"
					row.TypedOutput = "WorkspaceView with Go-persisted removed allow_dirs[]"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/workspace-management/workspace-management.test.tsx#relocates workspace using the canonical ID, keeps detail route and updates access roots")
					row.Reason = "Workspace Access pane and canonical Go allowed-directory remove, including missing-owner denial, are proven."
				case WorkspaceUnregister:
					row.TypedInput = "workspace.unregister {ID:string}, requires explicit destructive Desktop dialog confirmation"
					row.TypedOutput = "WorkspaceView unregistered by Go, preserving local project files and workspace state"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/workspace-management/workspace-management.test.tsx#unregisters the selected workspace only after explicit dialog confirmation", "desktop/src/workspace-management/workspace-management.test.tsx#fails closed when a resource disappeared before a destructive confirmation")
					row.Reason = "Explicit Desktop confirmation and Go owner unregister preserve local project data, reject removed resources and clear registration."
				case WorkspacePurge:
					row.TypedInput = "workspace.purge {Target:string,Confirm:true} with confirmed native Desktop transport"
					row.TypedOutput = "WorkspaceView for Go-purged state; project data preserved and local .cm state removed"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/workspace-management/workspace-management.test.tsx#distinguishes unregister from purge and requires typed ID before purging")
					row.Reason = "Typed-ID dialog and dual Go/native confirmation enforce destructive state removal while preserving project files."
				}
			}
		case UpstreamServerConfigure, UpstreamServerEnable, UpstreamServerDisable, UpstreamServerRemove:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Current authenticated Go Desktop target/run/generation, selected server ID and owner-issued opaque HMAC precondition"
				row.Availability = "Go upstream manager enforces per-ID serialized compare-and-mutate; unavailable/stale/missing server returns a coded error"
				row.Preconditions = "Current bound Desktop operator session, fresh sanitized show/snapshot, Go owner 64-hex fingerprint and explicit UI confirmation before mutation"
				row.Progress = "Canonical per-server Go committed configuration result or conflict/denial, never a client-inferred success from stale view"
				row.SourceEvidence = "desktop/src/operator/upstream/model.ts; desktop/src/operator/upstream/index.tsx; internal/application/upstream.go; internal/upstream/manager.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"desktop/src/operator/upstream/model.test.ts#refuses stale changes and preserves the same selected server",
					"desktop/src/operator/upstream/atomic-precondition-contract.test.ts#uses fresh Go precondition and current runtime binding for each operation",
					"desktop/src/operator/upstream/atomic-precondition-contract.test.ts#does not dispatch mutation if current Go state differs from selected sanitized snapshot",
					"internal/runtime/desktoptransport/upstream_contract_test.go#TestDesktopUpstreamAuthenticatedOfflineOwnerParity",
					"internal/application/upstream_test.go#TestDesktopUpstreamShowProvidesOwnerFingerprint",
					"internal/upstream/manager_conditional_test.go#TestConditionalMutationSerializesCompetingWriters",
					"internal/upstream/manager_conditional_test.go#TestConditionalMutationRejectsStaleAndMissingWithoutCleanup",
				}
				switch spec.ID {
				case UpstreamServerConfigure:
					row.TypedInput = "upstream.server.configure {id:string,server:UpstreamServer,ExpectedFingerprint:string}, confirmed=true"
					row.TypedOutput = "Go persisted and redacted UpstreamServer; preserved existing protected env and headers or atomic conflict"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/upstream/model.test.ts#uses canonical add/configure operation envelopes and Go confirmation")
				case UpstreamServerEnable:
					row.TypedInput = "upstream.server.enable {id:string,ExpectedFingerprint:string}, confirmed=true"
					row.TypedOutput = "Go committed redacted UpstreamServer with enabled:true or atomic conflict"
				case UpstreamServerDisable:
					row.TypedInput = "upstream.server.disable {id:string,ExpectedFingerprint:string}, confirmed=true"
					row.TypedOutput = "Go committed redacted UpstreamServer with enabled:false or atomic conflict"
				case UpstreamServerRemove:
					row.TypedInput = "upstream.server.remove {id:string,ExpectedFingerprint:string}, confirmed=true after destructive dialog"
					row.TypedOutput = "Go-removed redacted UpstreamServer ID or atomic conflict; cleanup result remains explicit"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/upstream/index.test.tsx#confirms deletion and binds it to the selected Go server")
				}
				row.Reason = "Desktop's Go-issued opaque precondition is checked inside the same canonical per-server manager mutation gate as persistence, with independently verified UI binding, credential redaction and stale-writer rejection."
			}
		case UpstreamServerList, UpstreamServerShow, UpstreamServerAdd:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated current Go runtime target/run/generation and selected upstream MCP server ID"
				row.Availability = "Bound Go upstream manager; missing server, malformed fixture, stale or unbound session reject requests"
				row.Preconditions = "Current operator run binding and canonical Go upstream registry; add requires explicit confirmation"
				row.Progress = "One typed Go upstream registry result or coded failure without starting an external MCP process"
				row.SourceEvidence = "desktop/src/operator/upstream/model.ts; desktop/src/operator/upstream/index.tsx; internal/application/upstream.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"desktop/src/operator/upstream/model.test.ts#fails closed on missing run/generation/connected and preserves exact bound invocation",
					"desktop/src/operator/upstream/index.test.tsx#does not call any Go operation without a current session",
					"internal/runtime/desktoptransport/upstream_contract_test.go#TestDesktopUpstreamAuthenticatedOfflineOwnerParity",
				}
				switch spec.ID {
				case UpstreamServerList:
					row.TypedInput = "upstream.server.list {} bound to authenticated Go owner"
					row.TypedOutput = "Redacted UpstreamServer[] with canonical IDs, transport and enabled status"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/upstream/index.test.tsx#shows sanitized servers with independent panes and discovers canonical tools on demand")
					row.Reason = "Authenticated Go owner inventory, bounded sanitized Desktop list and source-scoped session tests are proven."
				case UpstreamServerShow:
					row.TypedInput = "upstream.server.show {id:string} with Go owner identity validation"
					row.TypedOutput = "Sanitized UpstreamServer or not_found for missing ID"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/upstream/model.test.ts#refuses stale changes and preserves the same selected server")
					row.Reason = "Typed selected-server inspector and authenticated Go owner detail with missing-server denial are proven."
				case UpstreamServerAdd:
					row.TypedInput = "upstream.server.add {server:UpstreamServer}, confirmed=true; transport-specific form validated"
					row.TypedOutput = "UpstreamServer persisted by Go owner, duplicate/invalid config rejected"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/upstream/model.test.ts#uses canonical add/configure operation envelopes and Go confirmation", "desktop/src/operator/upstream/model.test.ts#validates transport-specific configuration and import via the shared JSON parser")
					row.Reason = "Typed Desktop add/import workflow and confirmed authenticated Go registry mutation with offline fixtures are verified."
				}
			}
		case LLMStatus, LLMProviderModels, LLMProviderAdd, LLMProviderConfigure, LLMProviderCredentialSet, LLMProviderCredentialClear:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Go target/run/generation and selected conventional LLM provider; managed credentials remain Go-owned"
				row.Availability = "Bound connected Go runtime; stale session, invalid provider, denied operation and missing model results produce errors"
				row.Preconditions = "Current operator session, Go provider ownership and validated typed input; protected credential set and Desktop credential clear require user confirmation"
				row.Progress = "Go owner result or coded denial; credential writes are verified through Go managed-secret state and only masked metadata is returned"
				row.SourceEvidence = "desktop/src/operator/llm/model.ts; desktop/src/operator/llm/index.tsx; desktop/src-tauri/src/native/mod.rs; internal/application/llm_operations.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"desktop/src/operator/llm/index.test.tsx#blocks all Go and protected credential operations on a stale session and rejects foreign model catalog",
					"internal/runtime/desktoptransport/desktop_llm_parity_test.go#TestDesktopLLMAuthenticatedOperatorCredentialParity",
				}
				switch spec.ID {
				case LLMStatus:
					row.TypedInput = "llm.status {} bound to the current authenticated Desktop Go session"
					row.TypedOutput = "LLMStatusResult with active provider, provider inventory and redacted credential previews"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/llm/index.test.tsx#ignores a late provider status response after changing the target")
					row.Reason = "Go-bound provider status page and authenticated redacted owner response are independently tested, including stale-target rejection."
				case LLMProviderModels:
					row.TypedInput = "llm.provider.models {id,query:{search,offset,limit,refresh,check_access}}"
					row.TypedOutput = "LLMModelCatalog {provider_id,models[],matched,has_more} with matching provider identity"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/llm/index.test.tsx#sends model search through Go and probes provider readiness without changing selection")
					row.Reason = "Explicit provider-scoped Go model query, bounded validated result and authenticated offline fixture are proven."
				case LLMProviderAdd:
					row.TypedInput = "llm.provider.add {id,config:LLMProviderConfig} without credential fields"
					row.TypedOutput = "LLMProviderResult from canonical Go custom-provider registration"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/llm/index.test.tsx#adds a provider via Go after local validation and never serializes secret into the config")
					row.Reason = "Custom provider form and authenticated Go registration are tested without sending secrets in provider configuration."
				case LLMProviderConfigure:
					row.TypedInput = "llm.provider.configure {id,config?:LLMProviderConfig,model?:string} without credentials"
					row.TypedOutput = "LLMProviderResult reflecting Go-owned provider/model configuration"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/llm/index.test.tsx#loads a provider list, status, core guards, model discovery and selection through bound runtime")
					row.Reason = "Typed provider/model form, authenticated Go configuration and secret-field rejection are proven."
				case LLMProviderCredentialSet:
					row.TypedInput = "Trusted native desktop_llm_credential_set {provider_id,credential,expected_target_id,expected_generation,expected_run_id}; Go protected dispatch requires confirmed=true"
					row.TypedOutput = "LLMCredentialResult {provider_id,configured,preview} with masked preview, no raw credential"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/llm/index.test.tsx#sets a credential only via privileged one-time native command with target/run fencing and masked result")
					row.Reason = "One-time native credential command invokes the authenticated Go managed-secret owner with confirmation, masking and denied malformed writes."
				case LLMProviderCredentialClear:
					row.TypedInput = "llm.provider.credential.clear {id}; Desktop requires explicit destructive dialog confirmation"
					row.TypedOutput = "LLMCredentialResult with configured=false and redacted preview after Go secret removal"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/llm/index.test.tsx#requires destructive confirmation before removing custom provider or clearing a managed credential")
					row.Reason = "Desktop clear confirmation and authenticated Go managed-secret terminal removal are verified without raw credential output."
				}
			}
		case LLMProviderSelect, LLMProviderRemove, LLMProviderProbe:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated current Go target/run/generation and selected registered LLM provider"
				row.Availability = "Bound Go LLM owner; nonexistent provider returns not_found; external readiness probes can be unavailable"
				row.Preconditions = "Current authenticated Desktop operator session and registered provider; removal requires confirmation and cannot remove active/core provider"
				row.Progress = "Canonical Go provider selection/removal/probe result or coded denial; stale session and unbound dispatcher cannot mutate provider state"
				row.SourceEvidence = "desktop/src/operator/llm/index.tsx; desktop/src/operator/llm/model.ts; internal/application/llm_operations.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"desktop/src/operator/llm/index.test.tsx#blocks all Go and protected credential operations on a stale session and rejects foreign model catalog",
					"internal/runtime/desktoptransport/llm_actions_parity_test.go#TestDesktopLLMProviderActionsAuthenticatedOfflineParity",
				}
				switch spec.ID {
				case LLMProviderSelect:
					row.TypedInput = "llm.provider.select {id:string} bound to authenticated runtime"
					row.TypedOutput = "LLMProviderResult {id,selected:true} with Go-persisted active provider"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/llm/index.test.tsx#selects a custom provider through the authenticated Go session")
					row.Reason = "First-class selection UI and authenticated Go-owned persistent provider switch are tested, including missing provider denial."
				case LLMProviderRemove:
					row.TypedInput = "llm.provider.remove {id:string}, confirmed=true after destructive dialog"
					row.TypedOutput = "LLMProviderRemoveResult {provider_id,removed:true} confirmed by Go status inventory"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/llm/index.test.tsx#removes a custom provider only after the destructive dialog confirms the current run")
					row.Reason = "Desktop confirmation and Go owner reject unconfirmed/active deletion; a switched-out custom provider can be removed and disappears from status."
				case LLMProviderProbe:
					row.TypedInput = "llm.provider.probe {id:string} bound to current Go session; external check explicitly user-triggered"
					row.TypedOutput = "LLMProbeResult {provider_id,model,readiness} without changing active provider"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/operator/llm/index.test.tsx#sends model search through Go and probes provider readiness without changing selection")
					row.Reason = "Explicit operator probe is authenticated and provider-scoped; offline injected backend test proves typed readiness and no selection mutation."
				}
			}
		case WorkspaceContainerList, WorkspaceContainerShow, WorkspaceContainerMembershipList,
			WorkspaceContainerCreate, WorkspaceContainerRename, WorkspaceContainerDelete,
			WorkspaceContainerAdd, WorkspaceContainerRemove:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Go target/run/generation; selected canonical workspace or container ID when applicable"
				row.Availability = "Connected Go workspace owner; unknown container/workspace or invalid scope returns a coded denial"
				row.Preconditions = "Current operator-bound runtime session and Go workspace manager; container deletion requires explicit confirmation"
				row.Progress = "One authenticated Go owner query/mutation result with exact container identity or a coded error, never fabricated local state"
				row.SourceEvidence = "desktop/src/workspace-management/client.ts; desktop/src/workspace-management/index.tsx; internal/application/workspaces.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"desktop/src/workspace-management/client.test.ts#refuses unbound runtime sessions before native operations",
					"internal/runtime/desktoptransport/workspace_containers_parity_test.go#TestDesktopWorkspaceContainersAuthenticatedOwnerRoundtrip",
					"internal/runtime/desktoptransport/workspace_reads_transport_test.go#TestDesktopWorkspaceReadsRejectUnauthorizedOrStaleControlBinding",
				}
				switch spec.ID {
				case WorkspaceContainerList:
					row.TypedInput = "workspace.container.list {} bound to the current authenticated runtime"
					row.TypedOutput = "WorkspaceContainerView[] with Go-owned IDs, names and workspace memberships"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/workspace-management/client.test.ts#binds reads, chunked context snapshot and mutations to the current runtime identity")
				case WorkspaceContainerShow:
					row.TypedInput = "workspace.container.show {ID:string} bound to current run and container identity"
					row.TypedOutput = "WorkspaceContainerView or not_found"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/workspace-management/client.test.ts#uses canonical Go workspace detail and membership read contracts")
				case WorkspaceContainerMembershipList:
					row.TypedInput = "workspace.container.membership.list {WorkspaceID:string} scoped to selected workspace"
					row.TypedOutput = "WorkspaceContainerView[] for Go-owned workspace membership"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/workspace-management/client.test.ts#uses canonical Go workspace detail and membership read contracts")
				case WorkspaceContainerCreate:
					row.TypedInput = "workspace.container.create {Name:string}"
					row.TypedOutput = "WorkspaceContainerView from Go owner after creation"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/workspace-management/workspace-management.test.tsx#creates, renames and deletes containers without touching registered workspaces")
				case WorkspaceContainerRename:
					row.TypedInput = "workspace.container.rename {ID:string,Name:string}"
					row.TypedOutput = "WorkspaceContainerView with persisted Go-owned name"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/workspace-management/workspace-management.test.tsx#creates, renames and deletes containers without touching registered workspaces")
				case WorkspaceContainerDelete:
					row.TypedInput = "workspace.container.delete {ID:string} confirmed=true"
					row.TypedOutput = "WorkspaceContainerView deleted identity, followed by not_found"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/workspace-management/workspace-management.test.tsx#creates, renames and deletes containers without touching registered workspaces")
				case WorkspaceContainerAdd:
					row.TypedInput = "workspace.container.add {ContainerID:string,WorkspaceIDs:string[]}"
					row.TypedOutput = "WorkspaceContainerView with Go-validated attached workspace membership"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/workspace-management/workspace-management.test.tsx#assigns and removes members from both container and workspace views")
				case WorkspaceContainerRemove:
					row.TypedInput = "workspace.container.remove {ContainerID:string,WorkspaceIDs:string[]}"
					row.TypedOutput = "WorkspaceContainerView with Go-validated detached workspace membership"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/workspace-management/workspace-management.test.tsx#assigns and removes members from both container and workspace views")
				}
				row.Reason = "First-class container workflow has bound Desktop page/client proof and authenticated Go owner transport with identity, authorization, membership, negative and confirmation regression cases."
			}
		case WorkspaceList, WorkspaceShow, WorkspaceAccessList:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Go target/run/generation and canonical workspace registry; detail/access constrained to the selected workspace ID"
				row.Availability = "Connected operator-bound Go workspace owner; missing workspace, invalid scope, unauthorized bootstrap or replaced run return coded denial"
				row.Preconditions = "Current trusted native session and Go operator authorization; workspace detail and access reads require a registered workspace ID"
				row.Progress = "Read-only canonical Go workspace result or a coded error; a stale native run cannot publish an old query result"
				row.SourceEvidence = "desktop/src/workspace-management/client.ts; desktop/src/workspace-management/index.tsx; internal/application/workspaces.go; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"desktop/src/workspace-management/client.test.ts#refuses unbound runtime sessions before native operations",
					"desktop/src/workspace-management/workspace-management.test.tsx#opens a workspace child route with overview, access, containers and context",
					"desktop/src/workspace-management/workspace-management.test.tsx#drops delayed workspace verification after switching the inspected resource",
					"internal/runtime/desktoptransport/workspace_reads_transport_test.go#TestDesktopWorkspaceReadsAuthenticatedCanonicalOwnerTransport",
					"internal/runtime/desktoptransport/workspace_reads_transport_test.go#TestDesktopWorkspaceReadsRejectUnauthorizedOrStaleControlBinding",
				}
				switch spec.ID {
				case WorkspaceList:
					row.TypedInput = "workspace.list {} bound to authenticated runtime; no caller-supplied target or workspace impersonation"
					row.TypedOutput = "WorkspaceView[] {id,path,allow_dirs?,legacy_ids?,available,error?} from Go workspace manager"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/workspace-management/client.test.ts#binds reads, chunked context snapshot and mutations to the current runtime identity")
					row.Reason = "Dedicated workspace inventory UI, exact session binding and authenticated Go workspace list with injected-target rejection are proven."
				case WorkspaceShow:
					row.TypedInput = "workspace.show {ID: string} bound to current runtime target/run/generation"
					row.TypedOutput = "WorkspaceView from Go workspace manager; not_found for missing ID"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/workspace-management/client.test.ts#uses canonical Go workspace detail and membership read contracts")
					row.Reason = "Workspace detail route and typed current-session query are backed by authenticated Go show and missing/invalid-ID denial."
				case WorkspaceAccessList:
					row.TypedInput = "workspace.access.list {ID: string} bound to current runtime target/run/generation"
					row.TypedOutput = "string[] of canonical workspace allowed-directory roots"
					row.TestEvidence = append(row.TestEvidence, "desktop/src/workspace-management/client.test.ts#uses canonical Go workspace detail and membership read contracts")
					row.Reason = "Workspace Access tab and typed current-session read are backed by canonical Go directory roots and invalid/cross-run denial."
				}
			}
		case RuntimeServiceRestart:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.ResourceScope = "Authenticated current Go target/run/generation and one independent service owner; no workspace-scoped restart"
				row.Availability = "Go owner currently authorizes restart, but Desktop transport only returns a legacy PID-scoped ACK"
				row.TypedInput = "runtime.service.restart {name: string}; confirmed and fenced to current native target/run/generation"
				row.TypedOutput = "Legacy {ok,name,pid} is an initiation ACK only, not a correlated terminal component operation"
				row.Preconditions = "Fresh canonical Go owner permission/revision check, destructive confirmation, and native session binding"
				row.Progress = "Unverified until an authenticated Go component-action operation ID and matching terminal status are provided"
				row.SourceEvidence = "desktop/src/operator/runtime-components.tsx; desktop/src-tauri/src/native/runtime/manager/gateway.rs; internal/runtime/desktoptransport/service_catalog_transport_test.go; internal/app/component_action.go"
				row.Reason = "Go has a separate component-action ledger, but Desktop's bound restart dispatcher still uses legacy /services/restart with no operation ID. Newer Ready/healthy owner revision or ACK alone cannot certify terminal success."
			}
		case TelemetryStatus, NotificationStatus:
			if row.State == DesktopCoverageGap && row.Mode == DesktopModeNormal {
				row.State = DesktopCoverageLive
				row.ResourceScope = "Authenticated Go runtime target/run/generation; owner status only, not native WebView health"
				row.Availability = "Connected and currently bound Go owner; unavailable or invalid domain responses remain unobserved, not healthy"
				row.Preconditions = "Operator read authorization and fresh native target/run/generation binding; no background mutation or confirmation"
				row.Progress = "One run-bound Go status read with independent domain failure projection; no terminal mutation receipt"
				row.SourceEvidence = "desktop/src/operator/runtime-observability-model.ts; desktop/src/operator/runtime-observability.tsx; internal/runtime/desktoptransport/operations.go"
				row.TestEvidence = []string{
					"desktop/src/operator/runtime-observability-model.test.ts#binds one initial read per operation to the selected target, run and generation",
					"desktop/src/operator/runtime-observability-model.test.ts#does not leak sensitive telemetry or notification owner fields",
					"desktop/src/operator/runtime-observability-model.test.ts#keeps successful reads when another owner fails validation or rejects",
					"desktop/src/operator/runtime-observability.test.tsx#does not use status from previous run and preserves unobserved label",
					"desktop/src/operator/runtime-observability.test.tsx#discards late telemetry and notification data after an actual runtime run switch",
					"internal/runtime/desktoptransport/observability_reads_test.go#TestDesktopObservabilityReadTypedOwnerPayloadAndCapability",
					"internal/runtime/desktoptransport/observability_reads_test.go#TestDesktopObservabilityReadsRejectMalformedEnvelopeAndUnbound",
				}
				if spec.ID == TelemetryStatus {
					row.TypedInput = "telemetry.status {}, scoped to current Go target/run/generation"
					row.TypedOutput = "TelemetrySnapshot {effective,persisted,source,environmentOverride,endpointAvailable,identityPresent}, never raw identity or endpoint"
					row.TestEvidence = append(row.TestEvidence,
						"desktop/src/operator/runtime-observability-model.test.ts#distinguishes effective telemetry override from persisted preference",
						"internal/runtime/desktoptransport/observability_reads_test.go#TestDesktopObservabilityTelemetryEffectiveOverrideAndReadOnly")
					row.Reason = "Go telemetry owner read distinguishes effective environment override from persisted setting without creating an identity or leaking endpoints."
				} else {
					row.TypedInput = "notification.status {}, scoped to current Go target/run/generation"
					row.TypedOutput = "NotificationsSnapshot {stopped,providers[]} with sanitized live/persisted provider metadata; no tokens or raw errors"
					row.TestEvidence = append(row.TestEvidence,
						"desktop/src/operator/runtime-observability-model.test.ts#keeps notification provider read sanitized",
						"internal/runtime/desktoptransport/observability_reads_test.go#TestDesktopObservabilityNotificationLivePersistedAndUnavailable")
					row.Reason = "Go notification owner read distinguishes live coordinator config, persisted fallback and absent coordinator; it never claims provider availability from fallback."
				}
			}
		}
		applyDesktopProof(&row)
		report.Operations = append(report.Operations, row)
	}
	sort.Slice(report.Operations, func(i, j int) bool { return report.Operations[i].Operation < report.Operations[j].Operation })
	return report, nil
}

func isDesktopDeveloperOperation(id ID) bool {
	switch id {
	case "integration.caveman.turn", "integration.fanout.turn", "integration.ponytail.turn":
		return true
	}
	return strings.HasPrefix(string(id), "shell.") ||
		strings.HasPrefix(string(id), "node.") ||
		strings.HasPrefix(string(id), "screenshot.")
}

func DesktopCoverageJSON() ([]byte, error) {
	report, err := DesktopCoverageSnapshot()
	if err != nil {
		return nil, err
	}
	data, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(data, '\n'), nil
}
