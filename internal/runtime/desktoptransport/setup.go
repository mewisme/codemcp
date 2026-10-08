package desktoptransport

import (
	"context"
	"errors"
	"strings"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	tracepkg "go.mewis.me/codemcp/internal/trace"
)

const (
	SetupInspectRequest = "desktop.setup.inspect"
	SetupExecuteRequest = "desktop.setup.execute"
	SetupVerifyRequest  = "desktop.setup.verify"
)

type SetupWorkflow interface {
	Inspect(context.Context) application.SetupInventory
	Execute(context.Context, string) (application.SetupExecution, error)
	Verify(context.Context, string) (application.SetupVerification, error)
}

type SetupInspectInput struct {
	TargetID desktopprotocol.TargetID `json:"target_id"`
}

type SetupStepInput struct {
	TargetID desktopprotocol.TargetID `json:"target_id"`
	StepID   string                   `json:"step_id"`
}

type SetupInventoryResponse struct {
	TargetID     desktopprotocol.TargetID    `json:"target_id"`
	TargetKind   TargetKind                  `json:"target_kind"`
	Platform     string                      `json:"platform"`
	Arch         string                      `json:"arch"`
	Distribution string                      `json:"distribution,omitempty"`
	ConfigRootID string                      `json:"config_root_id"`
	Steps        []application.SetupStep     `json:"steps"`
	Settings     []application.SettingResult `json:"settings,omitempty"`
}

type SetupExecutionResponse struct {
	TargetID  desktopprotocol.TargetID   `json:"target_id"`
	Execution application.SetupExecution `json:"execution"`
}

type SetupVerificationResponse struct {
	TargetID     desktopprotocol.TargetID      `json:"target_id"`
	Verification application.SetupVerification `json:"verification"`
}

func (server *Server) handleSetupRequest(ctx context.Context, binding desktopprotocol.SessionBinding, request desktopprotocol.Envelope) (any, error) {
	if server == nil || server.setup == nil || server.targetInspector == nil {
		return nil, applicationOperationError(application.ErrorUnavailable)
	}
	target, err := server.targetInspector(ctx)
	if err != nil {
		return nil, err
	}
	if target.ID != binding.TargetID || target.RuntimeID != binding.RuntimeID || target.RunID != binding.RunID {
		return nil, &application.OperationError{Code: application.ErrorConflict, Stale: true, Err: errors.New("runtime target changed")}
	}
	switch request.Name {
	case SetupInspectRequest:
		input, err := decodeStrictJSON[SetupInspectInput](request.Payload)
		if err != nil || input.TargetID.Validate() != nil {
			return nil, applicationOperationError(application.ErrorInvalidArgument)
		}
		if input.TargetID != binding.TargetID {
			return nil, applicationOperationError(application.ErrorConflict)
		}
		return inspectSetupForTarget(ctx, server.setup, target)
	case SetupExecuteRequest:
		input, err := decodeStrictJSON[SetupStepInput](request.Payload)
		if err != nil {
			return nil, applicationOperationError(application.ErrorInvalidArgument)
		}
		return executeSetupForTarget(ctx, server.setup, target, input.TargetID, input.StepID)
	case SetupVerifyRequest:
		input, err := decodeStrictJSON[SetupStepInput](request.Payload)
		if err != nil {
			return nil, applicationOperationError(application.ErrorInvalidArgument)
		}
		return verifySetupForTarget(ctx, server.setup, target, input.TargetID, input.StepID)
	default:
		return nil, applicationOperationError(application.ErrorInvalidArgument)
	}
}

func InspectLocalSetup(ctx context.Context, workflow SetupWorkflow) (SetupInventoryResponse, error) {
	target, err := InspectLocalTarget(ctx)
	if err != nil {
		return SetupInventoryResponse{}, err
	}
	result, err := inspectSetupForTarget(ctx, workflow, target)
	if err != nil {
		return result, err
	}
	return appendSetupCatalog(ctx, result), nil
}

func ExecuteLocalSetup(ctx context.Context, workflow SetupWorkflow, expected desktopprotocol.TargetID, stepID string) (SetupExecutionResponse, error) {
	target, err := InspectLocalTarget(ctx)
	if err != nil {
		return SetupExecutionResponse{}, err
	}
	return executeSetupForTarget(ctx, workflow, target, expected, stepID)
}

func VerifyLocalSetup(ctx context.Context, workflow SetupWorkflow, expected desktopprotocol.TargetID, stepID string) (SetupVerificationResponse, error) {
	target, err := InspectLocalTarget(ctx)
	if err != nil {
		return SetupVerificationResponse{}, err
	}
	return verifySetupForTarget(ctx, workflow, target, expected, stepID)
}

func inspectSetupForTarget(ctx context.Context, workflow SetupWorkflow, target RuntimeTarget) (SetupInventoryResponse, error) {
	if workflow == nil {
		return SetupInventoryResponse{}, applicationOperationError(application.ErrorUnavailable)
	}
	if target.ID.Validate() != nil {
		return SetupInventoryResponse{}, applicationOperationError(application.ErrorInvalidArgument)
	}
	inventory := workflow.Inspect(ctx)
	steps := cloneSetupSteps(inventory.Steps)
	decorateSetupTargetState(steps, target)
	return SetupInventoryResponse{
		TargetID: target.ID, TargetKind: target.Kind,
		Platform: target.Platform, Arch: target.Arch, Distribution: target.Distribution,
		ConfigRootID: target.ConfigRootID, Steps: steps,
	}, nil
}

func appendSetupCatalog(ctx context.Context, response SetupInventoryResponse) SetupInventoryResponse {
	settings, err := application.NewSettingService().ListCatalog(ctx, "")
	if err != nil {
		// Setup must remain inspectable before the config store is initialized.
		settings = application.SettingCatalogTemplate()
	}
	for index := range settings {
		if settings[index].Spec.Secret {
			settings[index].Value = ""
		}
	}
	response.Settings = settings
	return response
}

func executeSetupForTarget(ctx context.Context, workflow SetupWorkflow, target RuntimeTarget, expected desktopprotocol.TargetID, stepID string) (SetupExecutionResponse, error) {
	if workflow == nil {
		return SetupExecutionResponse{}, applicationOperationError(application.ErrorUnavailable)
	}
	if expected.Validate() != nil || strings.TrimSpace(stepID) == "" {
		return SetupExecutionResponse{}, applicationOperationError(application.ErrorInvalidArgument)
	}
	if target.ID != expected {
		return SetupExecutionResponse{}, applicationOperationError(application.ErrorConflict)
	}
	if target.OwnershipConflict {
		return SetupExecutionResponse{}, applicationOperationError(application.ErrorConflict)
	}
	execution, err := workflow.Execute(ctx, strings.TrimSpace(stepID))
	if err != nil {
		if errors.Is(err, application.ErrUnknownSetupStep) {
			return SetupExecutionResponse{}, applicationOperationError(application.ErrorInvalidArgument)
		}
		return SetupExecutionResponse{}, err
	}
	execution.Step = decorateSetupStepTargetState(execution.Step, target)
	return SetupExecutionResponse{TargetID: target.ID, Execution: execution}, nil
}

func verifySetupForTarget(ctx context.Context, workflow SetupWorkflow, target RuntimeTarget, expected desktopprotocol.TargetID, stepID string) (SetupVerificationResponse, error) {
	if workflow == nil {
		return SetupVerificationResponse{}, applicationOperationError(application.ErrorUnavailable)
	}
	if expected.Validate() != nil || strings.TrimSpace(stepID) == "" {
		return SetupVerificationResponse{}, applicationOperationError(application.ErrorInvalidArgument)
	}
	if target.ID != expected {
		return SetupVerificationResponse{}, applicationOperationError(application.ErrorConflict)
	}
	verification, err := workflow.Verify(ctx, strings.TrimSpace(stepID))
	if err != nil {
		if errors.Is(err, application.ErrUnknownSetupStep) {
			return SetupVerificationResponse{}, applicationOperationError(application.ErrorInvalidArgument)
		}
		return SetupVerificationResponse{}, err
	}
	verification.Step = decorateSetupStepTargetState(verification.Step, target)
	verification.Verified = verification.Step.Ready
	return SetupVerificationResponse{TargetID: target.ID, Verification: verification}, nil
}

func cloneSetupSteps(values []application.SetupStep) []application.SetupStep {
	result := make([]application.SetupStep, len(values))
	for index, step := range values {
		result[index] = cloneSetupStep(step)
	}
	return result
}

func cloneSetupStep(step application.SetupStep) application.SetupStep {
	// The Desktop protocol requires JSON arrays, not null. A nil destination
	// would turn valid empty Go slices into JSON null during projection.
	step.Prerequisites = append([]string{}, step.Prerequisites...)
	step.Actions = append([]application.SetupAction{}, step.Actions...)
	step.Components = append([]application.SetupComponent{}, step.Components...)
	step.Diagnostics = append([]application.SetupDiagnostic{}, step.Diagnostics...)
	return step
}

func decorateSetupTargetState(steps []application.SetupStep, target RuntimeTarget) {
	for index := range steps {
		steps[index] = decorateSetupStepTargetState(steps[index], target)
	}
}

func decorateSetupStepTargetState(step application.SetupStep, target RuntimeTarget) application.SetupStep {
	if step.ID != application.SetupStepCoreRuntime {
		return step
	}
	if target.OwnershipConflict {
		step.State = application.SetupFailed
		step.Ready = false
		step.Retryable = false
		step.Actions = []application.SetupAction{application.SetupActionVerify}
		step.Diagnostics = append(step.Diagnostics, application.SetupDiagnostic{
			Code: "ownership_conflict", Message: setupTransportText("runtime target ownership conflicts with the canonical managed service"),
		})
		return step
	}
	switch target.State {
	case TargetIncompatible:
		step.State = application.SetupUnavailable
		step.Ready = false
		step.Retryable = false
		step.Actions = []application.SetupAction{application.SetupActionVerify}
		step.Diagnostics = append(step.Diagnostics, application.SetupDiagnostic{
			Code: "target_incompatible", Message: setupTransportText(firstTargetDiagnostic(target, "runtime target is incompatible")),
		})
	case TargetUnavailable:
		if step.State != application.SetupFailed {
			step.State = application.SetupNeedsAction
			step.Ready = false
			step.Retryable = true
		}
	}
	return step
}

func firstTargetDiagnostic(target RuntimeTarget, fallback string) string {
	for _, diagnostic := range target.Diagnostics {
		if value := strings.TrimSpace(diagnostic.Code); value != "" {
			return value
		}
	}
	return fallback
}

func setupTransportText(value string) string {
	value = tracepkg.SanitizeText(value)
	value = strings.Join(strings.Fields(strings.TrimSpace(value)), " ")
	const limit = 512
	if len(value) > limit {
		value = value[:limit]
	}
	return value
}
