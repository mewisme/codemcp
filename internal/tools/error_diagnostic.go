package tools

import (
	"errors"

	"go.mewis.me/codemcp/internal/controlguard"
	plandoc "go.mewis.me/codemcp/internal/plan"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/workspace"
)

type errorRecovery struct {
	Action     string `json:"action"`
	Suggestion string `json:"suggestion"`
}

type errorDiagnostic struct {
	Code       string        `json:"code"`
	ReasonCode string        `json:"reason_code"`
	Guard      string        `json:"guard"`
	Message    string        `json:"message"`
	Approvable bool          `json:"approvable"`
	Retryable  bool          `json:"retryable"`
	Recovery   errorRecovery `json:"recovery"`
}

type errorDiagnosticResponse struct {
	Error errorDiagnostic `json:"error"`
}

func diagnosticErrorResult(err error) (Result, bool) {
	detail, ok := describeToolError(err)
	if !ok {
		return Result{}, false
	}
	message := detail.Message + "\nGuard: " + detail.Guard + "; Reason: " + detail.ReasonCode + ". " + detail.Recovery.Suggestion
	if guard, guarded := controlguard.As(err); guarded {
		if guard.Code == controlguard.CodeSemanticRisk || guard.Code == controlguard.CodeControlPlaneMutation {
			message = guard.Error() + "\nGuard: " + detail.Guard + " (" + detail.ReasonCode + "). " + detail.Recovery.Suggestion
		}
	} else if workspaceFailure, ok := err.(*workspaceAccessFailure); ok && (workspaceFailure.reasonCode == "workspace_bound_mismatch" || workspaceFailure.reasonCode == "managed_workspace_mismatch") {
		message = workspaceFailure.Error() + "\nReason: " + detail.ReasonCode + ". " + detail.Recovery.Suggestion
	} else if errors.Is(err, plandoc.ErrExecutionBindingConflict) || errors.Is(err, plandoc.ErrExecutionRecoveryRequired) {
		message = err.Error() + "\nReason: " + detail.ReasonCode + ". " + detail.Recovery.Suggestion
	}
	return Result{
		Content:           []Content{{Type: "text", Text: message}},
		StructuredContent: errorDiagnosticResponse{Error: detail},
		IsError:           true,
		ResultType:        "complete",
	}, true
}

func describeToolError(err error) (errorDiagnostic, bool) {
	if guard, ok := controlguard.As(err); ok {
		return guardDiagnostic(guard), true
	}
	var workspaceFailure *workspaceAccessFailure
	if errors.As(err, &workspaceFailure) {
		return workspaceErrorDiagnostic(workspaceFailure), true
	}
	switch {
	case errors.Is(err, plandoc.ErrExecutionRecoveryRequired):
		return domainDiagnostic("plan_execution_recovery_required", "uncertain_lease", "plan.execution", "Plan execution ownership cannot be verified.", "request_operator_review", "Inspect the worktree lease. A trusted local operator must verify the old session or managed attempt has ended and its work has drained, or its runtime has stopped, before approving lease recovery."), true
	case errors.Is(err, plandoc.ErrExecutionWorktreeBusy):
		return domainDiagnostic("plan_execution_conflict", "worktree_owned_by_another_session", "plan.execution", "Another session already owns plan execution for this Git worktree.", "wait_for_owner_completion", "Call preview_plan_queue to inspect the active phase. The owning session must finish or call agent_complete(status=partial, blocked, or cancelled) before another session can bind. Do not bypass or delete lease files."), true
	case errors.Is(err, plandoc.ErrExecutionBindingConflict):
		return domainDiagnostic("plan_execution_conflict", "binding_or_lease_conflict", "plan.execution", "The plan execution binding or worktree lease conflicts with the current operation.", "refresh_plan_context", "Call project_context and preview_plan_queue to inspect the active binding. Do not bypass or delete lease files."), true
	case errors.Is(err, workspace.ErrUnavailable):
		return domainDiagnostic("workspace_unavailable", "workspace_not_available", "workspace.access", "The requested workspace is unavailable.", "inspect_workspace", "Call workspace_list to select an available registered workspace; then call project_context."), true
	case errors.Is(err, shellruntime.ErrBrokerProtocolIncompatible):
		return domainDiagnostic("native_broker_not_ready", "protocol_incompatible", "runtime.native_broker", "The protected broker protocol is incompatible with the runtime.", "inspect_broker", "Inspect CodeMCP broker status and versions from a trusted local operator interface. Do not bypass broker readiness."), true
	case errors.Is(err, shellruntime.ErrBrokerWorkerGrantUnavailable):
		return domainDiagnostic("native_broker_not_ready", "worker_grant_unavailable", "runtime.native_broker", "The protected broker cannot grant a native worker.", "inspect_broker", "Inspect native broker provisioning/readiness through an authorized operator interface."), true
	case errors.Is(err, shellruntime.ErrBrokerStatusUnavailable), errors.Is(err, shellruntime.ErrProtectedBrokerNotReady):
		return domainDiagnostic("native_broker_not_ready", "broker_status_unavailable", "runtime.native_broker", "Protected broker readiness could not be established.", "inspect_broker", "Inspect the protected broker status from a trusted local operator interface; do not disable worker isolation."), true
	case errors.Is(err, shellruntime.ErrAgentShellIsolationUnavailable), errors.Is(err, shellruntime.ErrAgentProcessIsolationUnavailable):
		return domainDiagnostic("shell_isolation_unavailable", "isolation_preflight_failed", "runtime.shell", "The required agent execution isolation is unavailable.", "inspect_execution_mode", "Inspect the configured agent shell mode and native worker readiness; do not bypass execution protection."), true
	case errors.Is(err, shellruntime.ErrNativeAgentLauncherUnavailable):
		return domainDiagnostic("native_worker_unavailable", "native_launch_preflight_failed", "runtime.native_worker", "The protected native worker failed a required launch preflight.", "inspect_native_worker", "Inspect native-worker readiness from an authorized operator interface; do not retry with altered protection settings."), true
	case errors.Is(err, shellruntime.ErrAgentResourcesClosed):
		return domainDiagnostic("shell_resources_closed", "execution_identity_closed", "runtime.shell.lifecycle", "Shell resources belonging to this execution identity have already been cleaned up.", "use_fresh_execution_identity", "A closed shell identity cannot be reset or reused. Managed agents require a new claimed attempt; ordinary MCP sessions require a fresh connection after updating the backend."), true
	default:
		return errorDiagnostic{}, false
	}
}

func workspaceErrorDiagnostic(failure *workspaceAccessFailure) errorDiagnostic {
	switch failure.reasonCode {
	case "workspace_required":
		return domainDiagnostic("workspace_access_denied", failure.reasonCode, "workspace.access", "A workspace_id is required for this operation.", "select_workspace", "Call workspace_list and provide an authorized ws_* workspace_id.")
	case "workspace_bound_mismatch", "managed_workspace_mismatch":
		return domainDiagnostic("workspace_access_denied", failure.reasonCode, "workspace.binding", "The tool call targets a different workspace from the bound session.", "use_bound_workspace", "Use the workspace assigned to this session. To work in another workspace, use an independently authorized session.")
	case "managed_session_inactive":
		return domainDiagnostic("workspace_access_denied", failure.reasonCode, "agent.session", "The managed child session is no longer active.", "return_to_controller", "Return control to the owning controller; a new managed session must be authorized before using workspace tools.")
	default:
		return domainDiagnostic("workspace_unavailable", "workspace_manager_unavailable", "workspace.access", "The workspace manager is unavailable.", "inspect_runtime", "Inspect the CodeMCP runtime from an authorized operator interface.")
	}
}

func domainDiagnostic(code, reason, guard, message, action, suggestion string) errorDiagnostic {
	return errorDiagnostic{
		Code: code, ReasonCode: reason, Guard: guard, Message: message,
		Recovery: errorRecovery{Action: action, Suggestion: suggestion},
	}
}

func guardDiagnostic(guard *controlguard.Error) errorDiagnostic {
	code := string(guard.Code)
	reason := publicGuardReason(guard.ReasonCode)
	if reason == "" {
		reason = "policy_denied"
	}
	var detail errorDiagnostic
	switch guard.Code {
	case controlguard.CodeProtectedState:
		message := "MCP shell cannot access CodeMCP private control-plane state."
		switch reason {
		case "protected_state_text_reference", "protected_path_reference":
			message = "MCP shell cannot access CodeMCP private control-plane state: command text references protected state."
		case "protected_state_path_token", "protected_path_token":
			message = "MCP shell cannot access CodeMCP private control-plane state: a shell argument resolves to protected state."
		case "protected_nested_shell":
			message = "MCP shell cannot access CodeMCP private control-plane state: a nested shell command references protected state."
		case "protected_shell_parse", "shell_parse_invalid":
			message = "MCP shell cannot access CodeMCP private control-plane state: shell syntax could not be inspected safely."
		case "protected_shell_depth", "nested_shell_depth_exceeded":
			message = "MCP shell cannot access CodeMCP private control-plane state: nested shell inspection depth exceeded."
		}
		detail = domainDiagnostic(code, reason, "workspace.shell.protected_state", message, "use_supported_tool", "Use authorized CodeMCP control-plane tools for private state and workspace tools for project files. Do not retry the protected shell path.")
	case controlguard.CodeContextTamper:
		detail = domainDiagnostic(code, reason, "workspace.shell.tool_context", "The command attempts to change the protected MCP tool execution context.", "remove_context_mutation", "Remove modifications to CM_TOOL_CONTEXT and run the legitimate command without changing tool identity.")
	case controlguard.CodeControlPlaneMutation:
		detail = domainDiagnostic(code, reason, "workspace.shell.control_plane", "This control-plane operation is not allowed through MCP shell in its current form.", "use_supported_tool", "Use the dedicated CodeMCP tool or a trusted local operator interface instead of chaining control-plane commands in shell.")
	case controlguard.CodeDestructiveMutation:
		detail = domainDiagnostic(code, reason, "workspace.shell.destructive_mutation", "A destructive operation requires additional authorization.", "review_operation", "Use the supported local approval workflow for eligible actions. Do not retry a denied request.")
	case controlguard.CodeHostMutation:
		detail = domainDiagnostic(code, reason, "workspace.shell.host_mutation", "The command may modify the host outside its workspace.", "review_operation", "Use an authorized tool or the supported local approval workflow for eligible host changes.")
	case controlguard.CodeExternalMutation, controlguard.CodeExternalAccess:
		detail = domainDiagnostic(code, reason, "workspace.shell.external_access", "The operation crosses an external access boundary.", "review_operation", "Use the supported local approval workflow if available, or remove the external operation.")
	case controlguard.CodeShellExecution:
		detail = domainDiagnostic(code, reason, "runtime.shell", "Shell execution is restricted by the current security policy.", "inspect_execution_mode", "Inspect the configured execution mode and use an authorized workspace tool.")
	case controlguard.CodeSemanticRisk:
		detail = domainDiagnostic(code, reason, "runtime.semantic_approval", "The action was blocked by a semantic safety review.", "review_operation", "Use the supported local approval workflow if available; otherwise revise the action to remain within workspace policy.")
	default:
		detail = domainDiagnostic("guard_denied", "policy_denied", "runtime.guard", "The operation was denied by a CodeMCP security guard.", "inspect_authorization", "Use an authorized tool or ask the local operator to review the action.")
	}
	detail.Approvable = guard.Approvable
	return detail
}

func publicGuardReason(reason string) string {
	switch reason {
	case "protected_path_reference", "protected_path_token", "nested_shell_depth_exceeded", "shell_parse_invalid",
		"protected_state_text_reference", "protected_state_path_token", "protected_nested_shell", "protected_shell_parse", "protected_shell_depth", "control_plane_command",
		"authorization_required", "unbounded_remote_session", "context_mutation":
		return reason
	default:
		return ""
	}
}
