package tools

import (
	"context"
	"encoding/json"
	"fmt"

	"go.mewis.me/codemcp/internal/backgrounddelivery"

	"go.mewis.me/codemcp/internal/instructioncontext"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/workspace"
)

type ProcessStatusResult struct {
	Processes []shellruntime.ProcessInfo `json:"processes"`
}

type ClearProcessesResult struct {
	Cleared int `json:"cleared"`
}

func RegisterShellTools(registry *Registry, workspaces *workspace.Manager, shell *shellruntime.Manager, processes *shellruntime.ProcessManager, brokers ...*backgrounddelivery.Broker) {
	var broker *backgrounddelivery.Broker
	if len(brokers) > 0 {
		broker = brokers[0]
	}
	registerWithApproval := func(name, title, description, input, output string, risk Risk, approval bool, handler Handler) {
		schema := Schema{
			Name: name, Title: title, Description: description,
			InputSchema: json.RawMessage(input), OutputSchema: json.RawMessage(output), Annotations: ToolAnnotations(risk), Capability: toolCapability(CapabilityDomainShell),
		}
		if approval {
			schema.Approval = inlineApprovalMetadata()
		}
		registry.MustRegister(name, schema, handler)
	}
	register := func(name, title, description, input, output string, risk Risk, handler Handler) {
		registerWithApproval(name, title, description, input, output, risk, false, handler)
	}
	registerApproval := func(name, title, description, input, output string, risk Risk, handler Handler) {
		registerWithApproval(name, title, description, input, output, risk, true, handler)
	}

	registerApproval("run_command", "Run Command", "Run commands in the caller-owned workspace shell. Managed agents default to sandboxed worker execution; host mode is an explicit trusted operator choice using host process identity, not sandbox isolation. Managed cwd is ephemeral; ordinary cwd persists. Use start_process for long-running commands.", `{"type":"object","properties":{"workspace_id":{"type":"string"},"command":{"type":"string"}},"required":["workspace_id","command"],"additionalProperties":false}`, `{"type":"object","properties":{"command":{"type":"string"},"cwd":{"type":"string"},"stdout":{"type":"string"},"stderr":{"type":"string"},"stdout_truncated":{"type":"boolean"},"stderr_truncated":{"type":"boolean"},"exit_code":{"type":"integer"},"timed_out":{"type":"boolean"}},"required":["command","cwd","stdout","stderr","stdout_truncated","stderr_truncated","exit_code","timed_out"],"additionalProperties":false}`, RiskCommand, func(ctx context.Context, args map[string]any) (Result, error) {
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return Result{}, err
		}
		command, err := requiredString(args, "command")
		if err != nil {
			return Result{}, err
		}
		ctx = shellruntime.WithExecutionSource(ctx, CallSource(ctx))
		value, err := shell.Exec(ctx, workspaceID, command)
		if err != nil {
			return Result{}, err
		}
		result := JSONResult(value)
		if value.ExitCode != 0 {
			result.IsError = true
		}
		return result, nil
	})

	register("shell_status", "Shell Status", "Show caller-owned cwd, command history and effective execution_mode (sandbox by default; host only by trusted operator policy). Host mode uses the host process identity rather than an isolated worker.", `{"type":"object","properties":{"workspace_id":{"type":"string"}},"required":["workspace_id"],"additionalProperties":false}`, `{"type":"object","properties":{"active":{"type":"boolean"},"cwd":{"type":"string"},"started_at":{"type":"string"},"recent_commands":{"type":"array","items":{"type":"string"}},"execution_mode":{"type":"string","enum":["sandbox","host"]}},"required":["active","cwd","started_at","recent_commands","execution_mode"],"additionalProperties":false}`, RiskRead, func(ctx context.Context, args map[string]any) (Result, error) {
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return Result{}, err
		}
		value, err := shell.StatusContext(ctx, workspaceID)
		if err != nil {
			return Result{}, err
		}
		return JSONResult(value), nil
	})

	register("shell_reset", "Shell Reset", "Reset caller-owned shell cwd to a workspace directory (default: workspace root) and return effective execution_mode. Reset never changes sandbox/host policy or worker identity.", `{"type":"object","properties":{"workspace_id":{"type":"string"},"path":{"type":"string"}},"required":["workspace_id"],"additionalProperties":false}`, `{"type":"object","properties":{"active":{"type":"boolean"},"cwd":{"type":"string"},"started_at":{"type":"string"},"recent_commands":{"type":"array","items":{"type":"string"}},"execution_mode":{"type":"string","enum":["sandbox","host"]}},"required":["active","cwd","started_at","recent_commands","execution_mode"],"additionalProperties":false}`, RiskEdit, func(ctx context.Context, args map[string]any) (Result, error) {
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return Result{}, err
		}
		path, err := optionalString(args, "path")
		if err != nil {
			return Result{}, err
		}
		value, err := shell.ResetContext(ctx, workspaceID, path)
		if err != nil {
			return Result{}, err
		}
		return JSONResult(value), nil
	})

	registerApproval("start_process", "Start Background Process", "Start a long-running command in caller-owned cwd/process namespace. Managed agents default to sandboxed worker execution; trusted operator host mode uses host process identity without sandbox isolation. No cwd-changing directives. Completion is lifecycle-driven; do not poll process_status/process_output while waiting.", `{"type":"object","properties":{"workspace_id":{"type":"string"},"command":{"type":"string"}},"required":["workspace_id","command"],"additionalProperties":false}`, `{"type":"object","properties":{"id":{"type":"string"},"execution_id":{"type":"string"},"pid":{"type":"integer"},"command":{"type":"string"},"cwd":{"type":"string"},"started_at":{"type":"string"}},"required":["id","pid","command","cwd","started_at"],"additionalProperties":false}`, RiskCommand, func(ctx context.Context, args map[string]any) (Result, error) {
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return Result{}, err
		}
		command, err := requiredString(args, "command")
		if err != nil {
			return Result{}, err
		}
		value, err := processes.Start(ctx, workspaceID, command)
		if err != nil {
			return Result{}, err
		}
		if broker != nil {
			if err := persistStartedBackgroundDelivery(ctx, broker, processes, workspaceID, value); err != nil {
				return Result{}, err
			}
		}
		return startProcessResult(ctx, value), nil
	})

	register("process_status", "Process Status", "Inspect caller-owned background process state for explicit diagnosis or recovery. Do not use this tool as a waiting loop.", `{"type":"object","properties":{"workspace_id":{"type":"string"},"id":{"type":"string"}},"required":["workspace_id"],"additionalProperties":false}`, `{"type":"object","properties":{"processes":{"type":"array","items":{"type":"object","properties":{"id":{"type":"string"},"execution_id":{"type":"string"},"pid":{"type":"integer"},"command":{"type":"string"},"cwd":{"type":"string"},"started_at":{"type":"string"},"running":{"type":"boolean"},"exit_code":{"type":["integer","null"]},"signal":{"type":["string","null"]}},"required":["id","pid","command","cwd","started_at","running","exit_code","signal"],"additionalProperties":false}}},"required":["processes"],"additionalProperties":false}`, RiskRead, func(ctx context.Context, args map[string]any) (Result, error) {
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return Result{}, err
		}
		id, err := optionalString(args, "id")
		if err != nil {
			return Result{}, err
		}
		values, err := processes.StatusContext(ctx, workspaceID, id)
		if err != nil {
			return Result{}, err
		}
		return JSONResult(ProcessStatusResult{Processes: values}), nil
	})

	register("process_output", "Process Output", "Inspect caller-owned process stdout/stderr for explicit diagnosis or recovery. Do not use this tool as a waiting loop.", `{"type":"object","properties":{"workspace_id":{"type":"string"},"id":{"type":"string"},"tail_chars":{"type":"integer","minimum":1,"maximum":200000,"default":40000}},"required":["workspace_id","id"],"additionalProperties":false}`, `{"type":"object","properties":{"id":{"type":"string"},"running":{"type":"boolean"},"exit_code":{"type":["integer","null"]},"signal":{"type":["string","null"]},"stdout":{"type":"string"},"stderr":{"type":"string"}},"required":["id","running","exit_code","signal","stdout","stderr"],"additionalProperties":false}`, RiskRead, func(ctx context.Context, args map[string]any) (Result, error) {
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return Result{}, err
		}
		id, err := requiredString(args, "id")
		if err != nil {
			return Result{}, err
		}
		tailChars, err := optionalInt(args, "tail_chars", 40000, 1, 200000)
		if err != nil {
			return Result{}, err
		}
		value, err := processes.OutputContext(ctx, workspaceID, id, tailChars)
		if err != nil {
			return Result{}, err
		}
		return JSONResult(value), nil
	})

	register("stop_process", "Stop Process", "Explicitly cancel or intervene in a caller-owned background process by id. Do not use cancellation as a completion-wait mechanism.", `{"type":"object","properties":{"workspace_id":{"type":"string"},"id":{"type":"string"},"force":{"type":"boolean","default":false}},"required":["workspace_id","id"],"additionalProperties":false}`, `{"type":"object","properties":{"id":{"type":"string"},"force":{"type":"boolean"},"already_exited":{"type":"boolean"}},"required":["id"],"additionalProperties":false}`, RiskEdit, func(ctx context.Context, args map[string]any) (Result, error) {
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return Result{}, err
		}
		id, err := requiredString(args, "id")
		if err != nil {
			return Result{}, err
		}
		force, err := optionalBool(args, "force", false)
		if err != nil {
			return Result{}, err
		}
		value, err := processes.StopContext(ctx, workspaceID, id, force)
		if err != nil {
			return Result{}, err
		}
		return JSONResult(value), nil
	})

	register("clear_processes", "Clear Finished Processes", "Remove finished caller-owned background process records for a workspace.", `{"type":"object","properties":{"workspace_id":{"type":"string"}},"required":["workspace_id"],"additionalProperties":false}`, `{"type":"object","properties":{"cleared":{"type":"integer"}},"required":["cleared"],"additionalProperties":false}`, RiskEdit, func(ctx context.Context, args map[string]any) (Result, error) {
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return Result{}, err
		}
		cleared, err := processes.ClearContext(ctx, workspaceID)
		if err != nil {
			return Result{}, err
		}
		return JSONResult(ClearProcessesResult{Cleared: cleared}), nil
	})
}

// The process may already be running when durable ownership registration
// fails. Never return an ordinary tracked-start success for an unowned job:
// stop it best-effort and report its real ID for diagnosis/recovery.
func persistStartedBackgroundDelivery(
	ctx context.Context,
	broker *backgrounddelivery.Broker,
	processes *shellruntime.ProcessManager,
	workspaceID string,
	started shellruntime.StartResult,
) error {
	owner := backgrounddelivery.OwnerFromContext(ctx)
	if broker == nil || !owner.Valid() {
		// Unclaimed ordinary shell clients have no conversational owner for
		// model continuation. Their process still belongs to ProcessManager.
		return nil
	}
	metadata := shellruntime.ExecutionMetadataFromContext(ctx)
	if broker.RegisterStart(backgrounddelivery.Registration{
		WorkspaceID: workspaceID,
		ProcessID:   started.ID,
		ExecutionID: started.ExecutionID,
		CallID:      metadata.CallID,
		Owner:       owner,
	}) {
		return nil
	}
	if processes != nil {
		if _, err := processes.StopContext(ctx, workspaceID, started.ID, true); err != nil {
			return fmt.Errorf("background process %s started but delivery ownership could not be persisted; automatic stop failed: %w", started.ID, err)
		}
	}
	return fmt.Errorf("background process %s started but delivery ownership could not be persisted; automatic continuation is unavailable", started.ID)
}

func startProcessResult(ctx context.Context, value shellruntime.StartResult) Result {
	result := JSONResult(value)
	result.Content = []Content{{
		Type: "text",
		Text: "Background process started. " + instructioncontext.BackgroundWorkGuidanceFor(projectBackgroundCapabilities(ctx)),
	}}
	return result
}
