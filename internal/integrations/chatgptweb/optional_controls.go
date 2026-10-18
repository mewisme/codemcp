package chatgptweb

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"time"
)

// optionalControlDiagnostic contains only capability metadata and fixed reason
// codes. Page text, model names, account details, and raw Evaluate errors are
// never retained or logged.
type optionalControlDiagnostic struct {
	Status string
	Reason string
}

func optionalProbeTimeout(controlTimeout time.Duration) time.Duration {
	budget := controlTimeout / 3
	if budget > 750*time.Millisecond {
		return 750 * time.Millisecond
	}
	return budget
}

func (driver *Driver) recordOptionalControlDiagnostic(status, reason string) {
	driver.mu.Lock()
	driver.optionalControls = optionalControlDiagnostic{Status: status, Reason: reason}
	driver.mu.Unlock()
	slog.Debug("ChatGPT Web optional control discovery", "status", status, "reason", reason)
}

func (driver *Driver) discoverOptionalControls(ctx context.Context, managed bool) (controlCapabilities, bool) {
	budget := optionalProbeTimeout(driver.controlTimeout)
	if managed {
		budget = min(driver.controlTimeout, 6*time.Second)
	}
	probeCtx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	for {
		capabilities, err := inspectControlCapabilities(probeCtx, driver.tab)
		if err != nil && !managed {
			reason := "probe_unavailable"
			if errors.Is(err, context.DeadlineExceeded) || errors.Is(probeCtx.Err(), context.DeadlineExceeded) {
				reason = "probe_timeout"
			}
			driver.recordOptionalControlDiagnostic("skipped", reason)
			return controlCapabilities{}, false
		}
		if err == nil {
			if capabilities.Origin != "https://chatgpt.com" {
				driver.recordOptionalControlDiagnostic("skipped", "unexpected_origin")
				return controlCapabilities{}, false
			}
			if capabilities.ComposerCount > 1 || capabilities.ModelControlCount > 1 || capabilities.ThinkControlCount > 1 || capabilities.SliderCount > 1 || capabilities.ModelMenuCount > 1 {
				driver.recordOptionalControlDiagnostic("skipped", "ambiguous_controls")
				return controlCapabilities{}, false
			}
			if capabilities.ComposerCount == 1 && (capabilities.ModelControlCount == 1 || capabilities.ThinkControlCount == 1) {
				driver.recordOptionalControlDiagnostic("available", "capabilities_detected")
				return capabilities, true
			}
			if !managed {
				driver.recordOptionalControlDiagnostic("skipped", "controls_unavailable")
				return controlCapabilities{}, false
			}
		}
		if !managed || probeCtx.Err() != nil {
			break
		}
		timer := time.NewTimer(100 * time.Millisecond)
		select {
		case <-probeCtx.Done():
			timer.Stop()
		case <-timer.C:
		}
		if probeCtx.Err() != nil {
			break
		}
	}
	driver.recordOptionalControlDiagnostic("skipped", "controls_unavailable")
	return controlCapabilities{}, false
}

func optionalAdjustmentTimeout(controlTimeout time.Duration) time.Duration {
	budget := controlTimeout / 2
	if budget > 2500*time.Millisecond {
		return 2500 * time.Millisecond
	}
	return budget
}

// configurePaidControls uses a single bounded budget for all optional
// interactions. A missing or drifting model/slider is a soft skip. Strict model
// verification happens separately and always takes precedence.
func (driver *Driver) configurePaidControls(ctx context.Context, request TurnRequest, capabilities controlCapabilities) bool {
	if capabilities.ModelControlCount != 1 {
		return false
	}
	budget := optionalAdjustmentTimeout(driver.controlTimeout)
	if request.RequireNonInstant {
		budget = min(driver.controlTimeout, 8*time.Second)
	}
	controlCtx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	driver.mu.Lock()
	effort := driver.effortIntent
	driver.mu.Unlock()
	inspected, inspectErr := inspectPaidSlider(controlCtx, driver.tab)
	if inspectErr != nil || !inspected.Available {
		if err := selectPaidEffortMenu(controlCtx, driver.tab, effort); err == nil {
			driver.recordOptionalControlDiagnostic("adjusted", "paid_menu_verified")
			return true
		}
		if inspectErr != nil {
			driver.recordOptionalControlDiagnostic("skipped", "slider_inspection_unavailable")
		} else {
			driver.recordOptionalControlDiagnostic("skipped", "slider_unavailable")
		}
		return false
	}
	if strings.TrimSpace(request.Model) == "" {
		result, err := selectAutomaticModel(controlCtx, driver.tab)
		if err != nil {
			driver.recordOptionalControlDiagnostic("skipped", "auto_model_unavailable")
			return false
		}
		if !result.Selected {
			driver.recordOptionalControlDiagnostic("skipped", "no_selectable_model")
			return false
		}
	}
	ticks, ok := sliderTicks(inspected.Minimum, inspected.Maximum, inspected.Step)
	if !ok {
		driver.recordOptionalControlDiagnostic("skipped", "slider_bounds_unsupported")
		return false
	}
	target, ok := effortSliderTarget(effort, ticks)
	if !ok {
		driver.recordOptionalControlDiagnostic("skipped", "slider_effort_unavailable")
		return false
	}
	if _, err := adjustPaidSlider(controlCtx, driver.tab, target, ticks); err != nil {
		driver.recordOptionalControlDiagnostic("skipped", "slider_adjustment_unavailable")
		return false
	}
	driver.recordOptionalControlDiagnostic("adjusted", "paid_controls_verified")
	return true
}

// configureStandaloneThink only applies when the DOM exposes a single Think
// control without a visible paid effort slider. It never derives behavior
// from account labels and never alters retained follow-up turns.
func (driver *Driver) configureStandaloneThink(ctx context.Context, capabilities controlCapabilities) bool {
	if capabilities.ThinkControlCount != 1 || capabilities.SliderCount != 0 {
		return false
	}
	driver.mu.Lock()
	effort := driver.effortIntent
	driver.mu.Unlock()
	enabled, ok := effortThinkState(effort)
	if !ok {
		driver.recordOptionalControlDiagnostic("skipped", "think_effort_unavailable")
		return false
	}
	controlCtx, cancel := context.WithTimeout(ctx, optionalAdjustmentTimeout(driver.controlTimeout))
	defer cancel()
	result, err := configureFreeThink(controlCtx, driver.tab, enabled)
	if err != nil {
		driver.recordOptionalControlDiagnostic("skipped", "think_adjustment_unavailable")
		return false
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
		return false
	}
	driver.recordOptionalControlDiagnostic("adjusted", "free_think_verified")
	return enabled
}

// prepareControlsAndComposer never treats optional capability discovery as a
// reason to fail a turn. Explicit model selection is a separate strict gate.
// All paths attempt bounded popover recovery, including a cancelled selection.
func (driver *Driver) prepareControlsAndComposer(ctx context.Context, request TurnRequest, initial bool) error {
	var capabilities controlCapabilities
	capabilityAvailable := false
	nonInstantVerified := !initial || !request.RequireNonInstant
	if initial {
		capabilities, capabilityAvailable = driver.discoverOptionalControls(ctx, request.RequireNonInstant)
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
	// Always preserve explicit model as the strict authoritative selection.
	// Automatic model/slider interaction is best-effort and only runs on the
	// first turn, never on retained follow-up conversations.
	if initial && selectionErr == nil && capabilityAvailable && ctx.Err() == nil {
		if capabilities.ThinkControlCount == 1 && capabilities.SliderCount == 0 {
			nonInstantVerified = driver.configureStandaloneThink(ctx, capabilities)
		} else {
			nonInstantVerified = driver.configurePaidControls(ctx, request, capabilities)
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
	if request.RequireNonInstant && !nonInstantVerified {
		return driverError(ErrorUIContract, "effort", "medium or high effort could not be verified", nil)
	}
	if recoveryErr != nil {
		return driverError(ErrorUIContract, "composer", "model popover could not be closed or composer focus could not be verified", recoveryErr)
	}
	return nil
}
