package chatgptweb

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

// optionalControlDiagnostic contains only capability metadata and fixed reason
// codes. Page text, model names, account details, and raw Evaluate errors are
// never retained or logged.
type optionalControlDiagnostic struct {
	Status string
	Reason string
	Trace  *ConnectorSurfaceTrace
}

func optionalProbeTimeout(controlTimeout time.Duration) time.Duration {
	budget := controlTimeout / 2
	if budget > 8*time.Second {
		return 8 * time.Second
	}
	return budget
}

func (driver *Driver) recordOptionalControlDiagnostic(status, reason string) {
	driver.mu.Lock()
	driver.optionalControls = optionalControlDiagnostic{Status: status, Reason: reason}
	driver.mu.Unlock()
	slog.Debug("ChatGPT Web optional control discovery", "status", status, "reason", reason)
}

func (driver *Driver) recordPaidControlFailure(ctx context.Context, reason string, managed bool) {
	var trace *ConnectorSurfaceTrace
	if managed {
		trace = driver.captureConnectorTrace(ctx, nil)
	}
	driver.recordOptionalControlDiagnostic("skipped", reason)
	if trace != nil {
		driver.mu.Lock()
		driver.optionalControls.Trace = trace
		driver.mu.Unlock()
	}
}

func (driver *Driver) discoverOptionalControls(ctx context.Context) (controlCapabilities, bool) {
	probeCtx, cancel := context.WithTimeout(ctx, optionalProbeTimeout(driver.controlTimeout))
	defer cancel()
	for {
		capabilities, err := inspectControlCapabilities(probeCtx, driver.tab)
		if err != nil {
			reason := "probe_unavailable"
			if errors.Is(err, context.DeadlineExceeded) || errors.Is(probeCtx.Err(), context.DeadlineExceeded) {
				reason = "probe_timeout"
			}
			driver.recordOptionalControlDiagnostic("skipped", reason)
			return controlCapabilities{}, false
		}
		if capabilities.Origin != "https://chatgpt.com" {
			driver.recordOptionalControlDiagnostic("skipped", "unexpected_origin")
			return controlCapabilities{}, false
		}
		if capabilities.ComposerCount != 1 || capabilities.ModelControlCount > 1 || capabilities.ThinkControlCount > 1 || capabilities.SliderCount > 1 || capabilities.ModelMenuCount > 1 {
			driver.recordOptionalControlDiagnostic("skipped", "ambiguous_controls")
			return capabilities, false
		}
		if capabilities.ModelControlCount != 0 || capabilities.ThinkControlCount != 0 {
			driver.recordOptionalControlDiagnostic("available", "capabilities_detected")
			return capabilities, true
		}
		select {
		case <-probeCtx.Done():
			driver.recordOptionalControlDiagnostic("skipped", "controls_unavailable")
			return capabilities, false
		case <-time.After(uiPollControlInterval):
		}
	}
}

func optionalAdjustmentTimeout(controlTimeout time.Duration) time.Duration {
	budget := controlTimeout / 2
	if budget > 5*time.Second {
		return 5 * time.Second
	}
	return budget
}

func paidSliderInspectionFailureCode(err error) string {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "slider_inspection_timeout"
	case errors.Is(err, context.Canceled):
		return "slider_inspection_cancelled"
	}
	message := strings.ToLower(err.Error())
	switch {
	case strings.Contains(message, "lifecycle state"), strings.Contains(message, "websurface is closed"):
		return "slider_inspection_surface_lost"
	case strings.Contains(message, "model picker"), strings.Contains(message, "popover"):
		return "slider_inspection_popup_state"
	case strings.Contains(message, "evaluation"), strings.Contains(message, "surface.evaluate"):
		return "slider_inspection_evaluate_error"
	default:
		return "slider_inspection_unavailable"
	}
}

// configurePaidControls adjusts only the existing model's effort slider.
// Explicit model selection is handled separately.
func (driver *Driver) configurePaidControls(ctx context.Context, capabilities controlCapabilities, managed bool) {
	if capabilities.ModelControlCount != 1 {
		return
	}
	if _, native := driver.tab.(browser.KeyboardInputTab); managed && !native {
		driver.recordPaidControlFailure(ctx, "native_keyboard_unavailable", managed)
		return
	}
	if managed {
		driver.mu.Lock()
		effort := driver.effortIntent
		driver.mu.Unlock()
		if effort == EffortLow {
			effort = EffortMedium
		}
		probeCtx, cancel := context.WithTimeout(ctx, optionalAdjustmentTimeout(driver.controlTimeout))
		verified, err := inspectSelectedReasoningEffort(probeCtx, driver.tab, effort)
		cancel()
		if err == nil && verified {
			driver.recordOptionalControlDiagnostic("adjusted", "selected_effort_verified")
			return
		}
	}
	controlCtx, cancel := context.WithTimeout(ctx, optionalAdjustmentTimeout(driver.controlTimeout))
	inspected, inspectionErr := inspectPaidSlider(controlCtx, driver.tab)
	cancel()
	if inspectionErr == nil && !inspected.Available && inspected.Error != "" {
		inspectionErr = errors.New(inspected.Error)
	}
	if inspectionErr != nil || !inspected.Available {
		driver.mu.Lock()
		effort := driver.effortIntent
		driver.mu.Unlock()
		if managed && effort == EffortLow {
			effort = EffortMedium
		}
		menuCtx, menuCancel := context.WithTimeout(ctx, optionalAdjustmentTimeout(driver.controlTimeout))
		_, menu, err := selectEffortMenu(menuCtx, driver.tab, effort)
		menuCancel()
		if err != nil {
			reason := "slider_unavailable"
			if inspectionErr != nil {
				reason = paidSliderInspectionFailureCode(inspectionErr)
			}
			if menu.RadioCount > 0 || menu.ItemCount > 0 {
				reason += fmt.Sprintf("_menu_radio_%d_item_%d_owned_%t", menu.RadioCount, menu.ItemCount, menu.ComposerOwned)
			}
			driver.recordPaidControlFailure(ctx, reason, managed)
			return
		}
		driver.recordOptionalControlDiagnostic("adjusted", "effort_menu_verified")
		return
	}
	ticks, ok := sliderTicks(inspected.Minimum, inspected.Maximum, inspected.Step)
	if !ok {
		driver.recordPaidControlFailure(ctx, "slider_bounds_unsupported", managed)
		return
	}
	driver.mu.Lock()
	effort := driver.effortIntent
	driver.mu.Unlock()
	if managed && effort == EffortLow {
		effort = EffortMedium
	}
	target, ok := effortSliderTarget(effort, ticks)
	if !ok {
		driver.recordPaidControlFailure(ctx, "slider_effort_unavailable", managed)
		return
	}
	controlCtx, cancel = context.WithTimeout(ctx, optionalAdjustmentTimeout(driver.controlTimeout))
	if _, err := adjustPaidSlider(controlCtx, driver.tab, target, ticks); err != nil {
		cancel()
		driver.recordPaidControlFailure(ctx, "slider_adjustment_unavailable", managed)
		return
	}
	cancel()
	driver.recordOptionalControlDiagnostic("adjusted", "paid_controls_verified")
}

// configureStandaloneThink only applies when the DOM exposes a single Think
// control without a visible paid effort slider. It never derives behavior
// from account labels and never alters retained follow-up turns.
func (driver *Driver) configureStandaloneThink(ctx context.Context, capabilities controlCapabilities, managed bool) {
	if capabilities.ThinkControlCount != 1 || capabilities.SliderCount != 0 {
		return
	}
	driver.mu.Lock()
	effort := driver.effortIntent
	driver.mu.Unlock()
	enabled, ok := effortThinkState(effort)
	if managed {
		enabled = true
	}
	if !ok {
		driver.recordOptionalControlDiagnostic("skipped", "think_effort_unavailable")
		return
	}
	controlCtx, cancel := context.WithTimeout(ctx, optionalAdjustmentTimeout(driver.controlTimeout))
	defer cancel()
	result, err := configureFreeThink(controlCtx, driver.tab, enabled)
	if err != nil {
		driver.recordOptionalControlDiagnostic("skipped", "think_adjustment_unavailable")
		return
	}
	if !result.Verified {
		switch result.Reason {
		case "disabled":
			driver.recordOptionalControlDiagnostic("skipped", "think_disabled")
		case "state_unknown":
			driver.recordOptionalControlDiagnostic("skipped", "think_state_unavailable")
		default:
			driver.recordOptionalControlDiagnostic("skipped", "think_unavailable")
		}
		return
	}
	driver.recordOptionalControlDiagnostic("adjusted", "free_think_verified")
}

// Explicit model selection is a separate strict gate. Managed connector turns
// require effort verification even when capability discovery finds no controls.
func (driver *Driver) prepareControlsAndComposer(ctx context.Context, request TurnRequest, initial bool) error {
	var capabilities controlCapabilities
	capabilityAvailable := false
	if initial {
		capabilities, capabilityAvailable = driver.discoverOptionalControls(ctx)
	}
	if initial && capabilityAvailable && capabilities.ModelControlCount == 1 &&
		strings.TrimSpace(request.Model) != "" && ctx.Err() == nil {
		// Chat mode is preferred even for explicit-model turns, but its
		// availability must never weaken strict explicit model verification.
		modeCtx, cancel := context.WithTimeout(ctx, optionalAdjustmentTimeout(driver.controlTimeout))
		modeErr := preferChatMode(modeCtx, driver.tab)
		cancel()
		if modeErr != nil {
			driver.recordOptionalControlDiagnostic("skipped", "chat_mode_unavailable")
		}
	}
	var selectionErr error
	if strings.TrimSpace(request.Model) != "" && ctx.Err() == nil {
		controlCtx, cancel := context.WithTimeout(ctx, driver.controlTimeout)
		controls, err := configureControls(controlCtx, driver.tab, request.Model)
		cancel()
		if err != nil {
			selectionErr = driverError(ErrorModelMismatch, "model controls", "explicit model selection could not be verified", err)
		} else if !controls.ModelVerified {
			selectionErr = driverError(ErrorModelMismatch, "model controls", "requested model was not verified", nil)
		}
	}
	// Effort adjustment is best-effort on the first turn; explicit model
	// selection remains a separate strict operation.
	if initial && selectionErr == nil && capabilityAvailable && ctx.Err() == nil {
		if capabilities.ThinkControlCount == 1 && capabilities.SliderCount == 0 {
			driver.configureStandaloneThink(ctx, capabilities, request.RequireConnector)
		} else {
			driver.configurePaidControls(ctx, capabilities, request.RequireConnector)
		}
	}

	// Cleanup is local to this owned tab and cannot submit a prompt. A brief
	// detached context permits popup recovery after a selection deadline, while
	// the cancelled parent turn remains unable to proceed to attachment.
	recoveryCtx := ctx
	if ctx.Err() != nil {
		recoveryCtx = context.WithoutCancel(ctx)
	}
	recoveryErr := driver.recoverComposer(recoveryCtx, request.RequireConnector)
	if err := ctx.Err(); err != nil {
		return driver.contextTurnError("preflight", err)
	}
	if selectionErr != nil {
		return selectionErr
	}
	if initial && request.RequireConnector {
		driver.mu.Lock()
		verified := capabilityAvailable && driver.optionalControls.Status == "adjusted"
		reason := driver.optionalControls.Reason
		trace := driver.optionalControls.Trace
		driver.mu.Unlock()
		if !verified {
			evidence := ""
			if trace != nil {
				evidence = ", active_picker=" + trace.Summary()
			}
			return driverError(ErrorUIContract, "effort", fmt.Sprintf("managed ChatGPT Web effort controls were unavailable or could not be verified (reason=%s, composer_buttons=%d, popup_buttons=%d, text_buttons=%d, effort_buttons=%d, model_controls=%d%s); connector and prompt were not entered", reason, capabilities.ComposerButtons, capabilities.ComposerPopupButtons, capabilities.ComposerTextButtons, capabilities.ComposerEffortButtons, capabilities.ModelControlCount, evidence), nil)
		}
	}
	if recoveryErr != nil {
		return driverError(ErrorUIContract, "composer", "model popover could not be closed or composer focus could not be verified", recoveryErr)
	}
	return nil
}
