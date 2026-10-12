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

func (driver *Driver) discoverOptionalControls(ctx context.Context) {
	probeCtx, cancel := context.WithTimeout(ctx, optionalProbeTimeout(driver.controlTimeout))
	defer cancel()
	capabilities, err := inspectControlCapabilities(probeCtx, driver.tab)
	if err != nil {
		reason := "probe_unavailable"
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(probeCtx.Err(), context.DeadlineExceeded) {
			reason = "probe_timeout"
		}
		driver.recordOptionalControlDiagnostic("skipped", reason)
		return
	}
	if capabilities.Origin != "https://chatgpt.com" {
		driver.recordOptionalControlDiagnostic("skipped", "unexpected_origin")
		return
	}
	if capabilities.ComposerCount != 1 || capabilities.ModelControlCount > 1 || capabilities.ThinkControlCount > 1 || capabilities.SliderCount > 1 || capabilities.ModelMenuCount > 1 {
		driver.recordOptionalControlDiagnostic("skipped", "ambiguous_controls")
		return
	}
	if capabilities.ModelControlCount == 0 && capabilities.ThinkControlCount == 0 {
		driver.recordOptionalControlDiagnostic("skipped", "controls_unavailable")
		return
	}
	driver.recordOptionalControlDiagnostic("available", "capabilities_detected")
}

// prepareControlsAndComposer never treats optional capability discovery as a
// reason to fail a turn. Explicit model selection is a separate strict gate.
// All paths attempt bounded popover recovery, including a cancelled selection.
func (driver *Driver) prepareControlsAndComposer(ctx context.Context, request TurnRequest, initial bool) error {
	if initial {
		driver.discoverOptionalControls(ctx)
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

	// Cleanup is local to this owned tab and cannot submit a prompt. A brief
	// detached context permits popup recovery after a selection deadline, while
	// the cancelled parent turn remains unable to proceed to attachment.
	recoveryCtx := ctx
	if ctx.Err() != nil {
		recoveryCtx = context.WithoutCancel(ctx)
	}
	recoveryErr := driver.recoverComposer(recoveryCtx)
	if err := ctx.Err(); err != nil {
		return driver.contextTurnError("preflight", err)
	}
	if selectionErr != nil {
		return selectionErr
	}
	if recoveryErr != nil {
		return driverError(ErrorUIContract, "composer", "model popover could not be closed or composer focus could not be verified", recoveryErr)
	}
	return nil
}
