package tools

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/controlguard"
	plandoc "go.mewis.me/codemcp/internal/plan"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
)

func TestErrorResultPreservesGuardDiagnosticsWithoutLeakingPrivateInputs(t *testing.T) {
	private := "/private/operator/.cm/runtime/control-secret"
	guard := controlguard.NewReason(controlguard.CodeProtectedState, "protected_path_reference", "denied "+private, false, &controlguard.Invocation{Command: "cat " + private})
	result := ErrorResult(errors.Join(errors.New("shell preflight"), guard))
	if !result.IsError || result.ResultType != "complete" || result.StructuredContent == nil {
		t.Fatalf("missing structured guard diagnostic: %#v", result)
	}
	data, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	for _, unsafe := range []string{private, "shell preflight", "denied " + private, "invocation", "cat "} {
		if strings.Contains(string(data), unsafe) {
			t.Fatalf("private information leaked in tool result: %s", data)
		}
	}
	var payload struct {
		IsError           bool `json:"isError"`
		StructuredContent struct {
			Error errorDiagnostic `json:"error"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		t.Fatal(err)
	}
	detail := payload.StructuredContent.Error
	if !payload.IsError || detail.Code != "protected_state_access" || detail.Guard != "workspace.shell.protected_state" || detail.ReasonCode != "protected_path_reference" || detail.Approvable || detail.Retryable || detail.Recovery.Action != "use_supported_tool" {
		t.Fatalf("incorrect guard diagnostic: %+v", detail)
	}
}

func TestErrorResultSanitizesUnknownGuardReason(t *testing.T) {
	result := ErrorResult(controlguard.NewReason(controlguard.CodeExternalMutation, "private/operator/path", "private command", false, nil))
	detail, ok := describeToolError(controlguard.NewReason(controlguard.CodeExternalMutation, "private/operator/path", "private command", false, nil))
	if !ok || detail.ReasonCode != "policy_denied" {
		t.Fatalf("unexpected diagnostic %+v", detail)
	}
	data, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "private/operator/path") || strings.Contains(string(data), "private command") {
		t.Fatalf("private reason or message leaked: %s", data)
	}
}

func TestProtectedGuardReasonVisibleToTextOnlyClients(t *testing.T) {
	tests := []struct {
		reason string
		hint   string
	}{
		{"protected_state_text_reference", "command text references protected state"},
		{"protected_state_path_token", "shell argument resolves to protected state"},
		{"protected_nested_shell", "nested shell command references protected state"},
		{"protected_shell_parse", "shell syntax could not be inspected safely"},
		{"protected_shell_depth", "nested shell inspection depth exceeded"},
	}
	for _, test := range tests {
		t.Run(test.reason, func(t *testing.T) {
			guard := controlguard.NewReason(controlguard.CodeProtectedState, test.reason, "private path /secret/operators/runtime", false, nil)
			result := ErrorResult(guard)
			if !result.IsError || len(result.Content) == 0 {
				t.Fatalf("no tool error: %+v", result)
			}
			text := result.Content[0].Text
			for _, want := range []string{test.hint, "Reason: " + test.reason, "Guard: workspace.shell.protected_state", "Use authorized CodeMCP control-plane tools"} {
				if !strings.Contains(text, want) {
					t.Fatalf("text-only client lost %q: %s", want, text)
				}
			}
			if strings.Contains(text, "/secret/operators/runtime") {
				t.Fatalf("private path leaked to text-only client: %s", text)
			}
		})
	}
}

func TestErrorResultDomainDiagnosticsPreserveReasonWithoutExposingCauses(t *testing.T) {
	tests := []struct {
		name   string
		err    error
		code   string
		reason string
	}{
		{"plan_conflict", errors.Join(plandoc.ErrExecutionBindingConflict, errors.New("secret lock digest")), "plan_execution_conflict", "binding_or_lease_conflict"},
		{"plan_occupied", errors.Join(plandoc.ErrExecutionBindingConflict, plandoc.ErrExecutionWorktreeBusy), "plan_execution_conflict", "worktree_owned_by_another_session"},
		{"plan_recovery", errors.Join(plandoc.ErrExecutionRecoveryRequired, errors.New("secret epoch")), "plan_execution_recovery_required", "uncertain_lease"},
		{"broker_protocol", errors.Join(shellruntime.ErrProtectedBrokerNotReady, shellruntime.ErrBrokerProtocolIncompatible), "native_broker_not_ready", "protocol_incompatible"},
		{"broker_grant", errors.Join(shellruntime.ErrProtectedBrokerNotReady, shellruntime.ErrBrokerWorkerGrantUnavailable), "native_broker_not_ready", "worker_grant_unavailable"},
		{"native_launch", errors.Join(shellruntime.ErrNativeAgentLauncherUnavailable, errors.New("secret environment")), "native_worker_unavailable", "native_launch_preflight_failed"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			result := ErrorResult(test.err)
			data, err := json.Marshal(result)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(data), "secret ") && !strings.HasPrefix(test.name, "plan_") {
				t.Fatalf("private cause leaked: %s", data)
			}
			detail, ok := describeToolError(test.err)
			if !ok || detail.Code != test.code || detail.ReasonCode != test.reason || detail.Recovery.Action == "" {
				t.Fatalf("missing recovery diagnostic: %+v", detail)
			}
		})
	}
}

func TestErrorResultPreservesLegacyUnknownErrorBehavior(t *testing.T) {
	result := ErrorResult(errors.New("ordinary tool error"))
	if !result.IsError || result.StructuredContent != nil || len(result.Content) != 1 || result.Content[0].Text != "ordinary tool error" {
		t.Fatalf("legacy error result changed: %+v", result)
	}
}

func TestWorkspaceGuardDiagnosticsHideSessionIdentity(t *testing.T) {
	cases := []struct {
		reason string
		code   string
		action string
	}{
		{"workspace_required", "workspace_access_denied", "select_workspace"},
		{"workspace_bound_mismatch", "workspace_access_denied", "use_bound_workspace"},
		{"managed_workspace_mismatch", "workspace_access_denied", "use_bound_workspace"},
		{"managed_session_inactive", "workspace_access_denied", "return_to_controller"},
		{"workspace_manager_unavailable", "workspace_unavailable", "inspect_runtime"},
	}
	for _, test := range cases {
		t.Run(test.reason, func(t *testing.T) {
			failure := &workspaceAccessFailure{reasonCode: test.reason, message: "agent_secret_123 cannot access workspace_private_123"}
			result := ErrorResult(failure)
			data, err := json.Marshal(result.StructuredContent)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(data), "agent_secret_123") || strings.Contains(string(data), "workspace_private_123") {
				t.Fatalf("workspace identity leaked: %s", data)
			}
			detail, ok := describeToolError(failure)
			if !ok || detail.Code != test.code || detail.ReasonCode != test.reason || detail.Recovery.Action != test.action {
				t.Fatalf("workspace diagnostic mismatch: %+v", detail)
			}
		})
	}
}

func TestRuntimeGuardActivityRedactsPrivateCauseAndReportsReason(t *testing.T) {
	runtime, workspaceID := newApprovalRuntime(t)
	const private = "/private/operator/state/credentials"
	runtime.Registry.MustRegister("test_diagnostic_guard", Schema{
		Name:        "test_diagnostic_guard",
		InputSchema: json.RawMessage(`{"type":"object","properties":{"workspace_id":{"type":"string"}},"required":["workspace_id"],"additionalProperties":false}`),
	}, func(context.Context, map[string]any) (Result, error) {
		return Result{}, controlguard.NewReason(controlguard.CodeProtectedState, "protected_state_path_token", "private state "+private, false, &controlguard.Invocation{Command: "cat " + private})
	})
	var finish CallObservation
	runtime.SetCallObserver(func(observation CallObservation) {
		if observation.Tool == "test_diagnostic_guard" && observation.Phase == "finish" {
			finish = observation
		}
	})
	result, err := runtime.Call(context.Background(), "test_diagnostic_guard", map[string]any{"workspace_id": workspaceID})
	if err != nil || !result.IsError {
		t.Fatalf("guard call returned %+v err=%v", result, err)
	}
	if finish.Tool != "test_diagnostic_guard" || finish.Status != "error" {
		t.Fatalf("guard completion was not observed: %+v", finish)
	}
	encoded, err := json.Marshal(finish)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), private) {
		t.Fatalf("private guard input leaked to activity: %s", encoded)
	}
	if !strings.Contains(string(encoded), "protected_state_path_token") || !strings.Contains(string(encoded), "workspace.shell.protected_state") {
		t.Fatalf("activity lost safe guard reason: %s", encoded)
	}
}

func TestObservedResultDropsRawDiagnosticFailureText(t *testing.T) {
	const private = "private lease payload not for activity"
	result := ErrorResult(errors.Join(plandoc.ErrExecutionBindingConflict, errors.New(private)))
	if !strings.Contains(result.Content[0].Text, private) {
		t.Fatal("compatibility fixture no longer covers raw error text")
	}
	observed, err := json.Marshal(observedResult("run_command", result))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(observed), private) {
		t.Fatalf("private tool failure leaked through activity result: %s", observed)
	}
	if !strings.Contains(string(observed), "binding_or_lease_conflict") || !strings.Contains(string(observed), "structuredContent") {
		t.Fatalf("activity result lost recovery diagnostic: %s", observed)
	}
}
