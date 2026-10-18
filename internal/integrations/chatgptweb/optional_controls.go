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

func (driver *Driver) discoverOptionalControls(ctx context.Context) (controlCapabilities, bool) {
	probeCtx, cancel := context.WithTimeout(ctx, optionalProbeTimeout(driver.controlTimeout))
	defer cancel()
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
		return controlCapabilities{}, false
	}
	if capabilities.ModelControlCount == 0 && capabilities.ThinkControlCount == 0 {
		driver.recordOptionalControlDiagnostic("skipped", "controls_unavailable")
		return controlCapabilities{}, false
	}
	driver.recordOptionalControlDiagnostic("available", "capabilities_detected")
	return capabilities, true
}

func optionalAdjustmentTimeout(controlTimeout time.Duration) time.Duration {
	budget := controlTimeout / 2
	if budget > 2500*time.Millisecond {
		return 2500 * time.Millisecond
	}
	return budget
}

// configurePaidControls returns false unless a non-Instant slider target was
// verified. The caller decides whether an unavailable control is a hard gate.
func (driver *Driver) configurePaidControls(ctx context.Context, request TurnRequest, capabilities controlCapabilities) bool {
	if capabilities.ModelControlCount != 1 {
		return false
	}
	controlCtx, cancel := context.WithTimeout(ctx, optionalAdjustmentTimeout(driver.controlTimeout))
	defer cancel()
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
	inspected, err := inspectPaidSlider(controlCtx, driver.tab)
	if err != nil {
		driver.recordOptionalControlDiagnostic("skipped", "slider_inspection_unavailable")
		return false
	}
	if !inspected.Available {
		driver.recordOptionalControlDiagnostic("skipped", "slider_unavailable")
		return false
	}
	ticks, ok := sliderTicks(inspected.Minimum, inspected.Maximum, inspected.Step)
	if !ok {
		driver.recordOptionalControlDiagnostic("skipped", "slider_bounds_unsupported")
		return false
	}
	actual := EffortInventory{Mode: "slider", CheckedAt: time.Now().UTC()}
	for level := 2; level <= len(ticks); level++ {
		actual.Levels = append(actual.Levels, level)
	}
	if !driver.observeEffort(request, actual) {
		return false
	}
	driver.mu.Lock()
	effort := driver.effortIntent
	driver.mu.Unlock()
	target, ok := effortSliderTargetAtLevel(effort, request.EffortLevel, ticks)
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
func (driver *Driver) configureStandaloneThink(ctx context.Context, request TurnRequest, capabilities controlCapabilities) bool {
	if capabilities.ThinkControlCount != 1 || capabilities.SliderCount != 0 {
		return false
	}
	if !driver.observeEffort(request, EffortInventory{Mode: "think", CheckedAt: time.Now().UTC()}) {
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

func (driver *Driver) observeEffort(request TurnRequest, actual EffortInventory) bool {
	if request.ObserveEffort != nil {
		if err := request.ObserveEffort(actual); err != nil {
			driver.recordOptionalControlDiagnostic("skipped", "effort_cache_unavailable")
			return false
		}
	}
	if request.ExpectedEffort.Valid() && !request.ExpectedEffort.SameLevels(actual) {
		driver.mu.Lock()
		driver.effortMismatch = true
		driver.mu.Unlock()
		return false
	}
	return true
}

// prepareControlsAndComposer strictly verifies non-Instant effort for managed
// subagents while preserving optional behavior for other callers.
func (driver *Driver) prepareControlsAndComposer(ctx context.Context, request TurnRequest, initial bool) error {
	var capabilities controlCapabilities
	capabilityAvailable := false
	nonInstantVerified := !initial || !request.RequireNonInstant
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
	// Always preserve explicit model as the strict authoritative selection.
	// Automatic model/slider interaction is best-effort and only runs on the
	// first turn, never on retained follow-up conversations.
	if initial && selectionErr == nil && capabilityAvailable && ctx.Err() == nil {
		if capabilities.ThinkControlCount == 1 && capabilities.SliderCount == 0 {
			nonInstantVerified = driver.configureStandaloneThink(ctx, request, capabilities)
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
	driver.mu.Lock()
	mismatch := driver.effortMismatch
	driver.mu.Unlock()
	if mismatch {
		return driverError(ErrorEffortMismatch, "effort", "cached effort options changed; retry with refreshed options", nil)
	}
	if request.RequireNonInstant && !nonInstantVerified {
		return driverError(ErrorUIContract, "effort", "non-Instant effort could not be verified", nil)
	}
	if recoveryErr != nil {
		return driverError(ErrorUIContract, "composer", "model popover could not be closed or composer focus could not be verified", recoveryErr)
	}
	return nil
}
