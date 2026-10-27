//go:build windows

package main

import (
	"context"
	"encoding/json"
	"io"

	"go.mewis.me/codemcp/internal/credentialbroker/winprovision"
)

func emitWindowsProvisioningInspection(ctx context.Context, out io.Writer, operation string) error {
	if ctx == nil || out == nil {
		return errProvisioningInspectionIncomplete
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	report, err := winprovision.Preflight(ctx, winprovision.Proposal{Operation: winprovision.Operation(operation)}, winprovision.Native{})
	if err != nil {
		return err
	}
	if err := json.NewEncoder(out).Encode(report); err != nil {
		return err
	}
	if !report.Ready {
		return errProvisioningInspectionIncomplete
	}
	return nil
}
