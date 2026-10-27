//go:build windows

package main

import (
	"context"

	"go.mewis.me/codemcp/internal/credentialbroker/winprovision"
)

func inspectWindowsWorkerProvisioning(ctx context.Context) (winprovision.PreflightReport, error) {
	return winprovision.Preflight(ctx, winprovision.Proposal{Operation: winprovision.Install}, winprovision.Native{})
}
