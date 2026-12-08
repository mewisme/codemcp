package capability

// desktopProofsLifecycle certifies runtime lifecycle operations. Up, down and
// restart of the whole runtime are executed by the native launcher manager
// (bound startRuntimeTarget/manageRuntimeTarget), verified outside the Go
// process being stopped. Independent component restart runs through the Go
// component-action ledger and returns an operation receipt.
var desktopProofsLifecycle = map[ID]desktopProof{
	RuntimeUp: {
		ResourceScope: "Exactly one inspected runtime target (target ID, switch generation, state); the native launcher starts only that target's installed executable",
		Availability:  "Offered only for a stopped target with a verified executable and no ownership conflict; a missing binary is a prerequisite message, an unadvertised operation is refused and nothing runs",
		TypedInput:    "startRuntimeTarget {target_id}; the native manager re-inspects the target and builds fixed argv without shell interpolation",
		TypedOutput:   "Fresh target inspection (state, run identity, diagnostics) that drives the connection refresh",
		Preconditions: "Selected target is unchanged, stopped and not conflicted; no Go connection is required because the Go runtime is not yet running",
		Progress:      "Native launcher inspection until the Go runtime advertises a run; Go readiness is never inferred from the spawn itself",
		Source:        "desktop/src/operator/runtime-actions.ts; desktop/src-tauri/src/native/runtime/launcher/lifecycle.rs; desktop/src-tauri/src/native/runtime/manager.rs",
		Tests: []string{
			"desktop/src-tauri/src/native/runtime/launcher/lifecycle.rs#lifecycle_command_refuses_unadvertised_operations_without_running_anything",
			"desktop/src-tauri/src/native/runtime/launcher/lifecycle.rs#confirmed_lifecycle_uses_exact_target_scope_argv_and_returns_a_fresh_inspection",
			"desktop/src-tauri/src/native/runtime/launcher/discovery.rs#inspection_reports_missing_and_stopped_targets_and_rejects_invalid_identity",
		},
		Reason: "Native-owned start of the exact inspected target with fresh-inspection outcome; Go-side lifecycle is not used because Go is not running.",
	},
	RuntimeDown: {
		ResourceScope: "Exactly one runtime target bound by target ID, native switch generation, observed state and Go run ID",
		Availability:  "Offered for a managed target that advertises runtime.down; stale target, switch or run, missing confirmation, missing executable or ownership conflict reject before any process action",
		TypedInput:    "manageRuntimeTarget {target_id, action: down, generation, state, run_id?, confirmed: true}; the Runtime page asks for explicit confirmation and always uses the native path, connected or not",
		TypedOutput:   "Fresh target inspection after the confirmed stop; success is the stopped state, not an acknowledgement",
		Preconditions: "Expected generation, observed state and run identity match the manager's current values; confirmation is mandatory",
		Progress:      "Native manager waits for and re-inspects the stopped state outside the process being stopped; cancellation or timeout leaves the truthful inspected state",
		Source:        "desktop/src/operator/runtime-actions.ts; desktop/src-tauri/src/native/runtime/launcher/lifecycle.rs; desktop/src-tauri/src/native/runtime/manager.rs",
		Tests: []string{
			"desktop/src/native/contract.test.ts#requires explicit generation, observed state and confirmation for native offline lifecycle",
			"desktop/src-tauri/src/native/runtime/manager.rs#offline_lifecycle_requires_fresh_target_generation_state_confirmation_and_binary",
			"desktop/src-tauri/src/native/runtime/manager.rs#native_lifecycle_rejects_missing_or_replaced_run_when_runtime_is_running",
			"desktop/src-tauri/src/native/runtime/launcher/lifecycle.rs#confirmed_lifecycle_uses_exact_target_scope_argv_and_returns_a_fresh_inspection",
		},
		Reason: "Stop is native, target/run/generation fenced and verified by a fresh inspection; the generic connected Go lifecycle call is no longer used.",
	},
	RuntimeRestart: {
		ResourceScope: "Exactly one runtime target bound by target ID, native switch generation, observed state and Go run ID",
		Availability:  "Offered for a managed target that advertises runtime.restart; stale or replaced run, missing confirmation or executable and ownership conflicts reject before any action",
		TypedInput:    "manageRuntimeTarget {target_id, action: restart, generation, state, run_id?, confirmed: true} after the Runtime page confirmation dialog",
		TypedOutput:   "Fresh target inspection after the confirmed restart; the new run is observed through reconnection, never assumed",
		Preconditions: "Expected generation, observed state and run identity match the manager's current values; confirmation is mandatory",
		Progress:      "Native manager drives stop and start of the same target and re-inspects it; the UI refreshes the connection and waits for the new Go run",
		Source:        "desktop/src/operator/runtime-actions.ts; desktop/src-tauri/src/native/runtime/launcher/lifecycle.rs; desktop/src-tauri/src/native/runtime/manager.rs",
		Tests: []string{
			"desktop/src/native/contract.test.ts#requires explicit generation, observed state and confirmation for native offline lifecycle",
			"desktop/src-tauri/src/native/runtime/manager.rs#offline_lifecycle_requires_fresh_target_generation_state_confirmation_and_binary",
			"desktop/src-tauri/src/native/runtime/manager.rs#native_lifecycle_rejects_missing_or_replaced_run_when_runtime_is_running",
			"desktop/src-tauri/src/native/runtime/launcher/lifecycle.rs#lifecycle_command_refuses_unadvertised_operations_without_running_anything",
		},
		Reason: "Restart is native, fenced to the exact target and run, and verified by inspection outside the stopping process.",
	},
	RuntimeServiceRestart: {
		ResourceScope: "One canonical Go component target (service or upstream) inside the authenticated Desktop session's run, matched by native target, switch generation and Go run ID",
		Availability:  "Offered only when the Go status projection marks restart supported and allowed for a direct operator scope; disabled, unconfigured, stale, unsupported, managed-agent or ungranted targets are denied and the owner is never invoked",
		TypedInput:    "runtime.service.restart {target, action, expected_run_generation, expected_target_generation, idempotency_key, confirm_disruption} confirmed; the Go run generation comes from the runtime target, not the native switch",
		TypedOutput:   "Go operation receipt {id, run_id, target, action, run_generation, target_generation, step}; a PID-only acknowledgement is rejected by the native gateway",
		Preconditions: "Confirmation dialog, preflight of runtime and component revisions and generations, direct operator scope, review bound to the real request ID, per-target single flight and idempotent replay of the same key",
		Progress:      "Ledger steps accepted, preflight, draining, replacing, verifying then ready, degraded, failed or cancelled; success is the same operation ID reaching ready with a healthy fresh owner, degraded asynchronous owners are promoted only when the owner proves health",
		Source:        "internal/runtime/desktoptransport/component_action.go; internal/cli/desktop_component_action.go; internal/app/component_action.go; internal/app/component_status_read.go; desktop/src/operator/runtime-components-model.ts; desktop/src/operator/runtime-components.tsx; desktop/src-tauri/src/native/runtime/manager/gateway.rs",
		Tests: []string{
			"internal/runtime/desktoptransport/component_action_test.go#TestDesktopComponentActionRequiresConfirmedStrictFencedInput",
			"internal/runtime/desktoptransport/component_action_test.go#TestDesktopComponentActionNeverReachesOwnerWithoutDirectOperatorScopeForTarget",
			"internal/runtime/desktoptransport/component_action_test.go#TestDesktopComponentActionWithoutOwnerNeverFallsBackToLegacyRestart",
			"internal/runtime/desktoptransport/component_action_test.go#TestDesktopComponentActionReturnsOwnerReceiptAndMapsOwnerFailures",
			"internal/cli/desktop_component_action_test.go#TestDesktopComponentActionBindsReviewToRealRequestAndReturnsReceipt",
			"internal/cli/desktop_component_action_test.go#TestDesktopComponentActionDeniesBeforeOwnerWhenNotAllowedOrNotOperator",
			"internal/app/component_action_test.go#TestComponentActionGuardsRejectUntrustedRequestsBeforeOwnerMutation",
			"internal/app/component_action_test.go#TestComponentActionLedgerIdempotencyAndOwnerTruthWithoutFakeReady",
			"internal/app/component_action_test.go#TestComponentStatusAllowsOnlyDescriptorBoundRestartForReadyRuntime",
			"desktop/src-tauri/src/native/runtime/manager/gateway.rs#restart_rejects_pid_only_acknowledgement_and_legacy_name_input",
			"desktop/src/operator/runtime-service-terminal.test.tsx#verifies only the same operation reaching ready on the Go run, never an unrelated newer revision",
		},
		Reason: "Desktop restart uses the Go component-action ledger and returns a verifiable operation receipt; the legacy /services/restart path remains only for CLI and TUI.",
	},
}
