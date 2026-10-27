//go:build !windows

package main

import (
	"context"

	"go.mewis.me/codemcp/internal/credentialbroker/winprovision"
)

func inspectWindowsWorkerProvisioning(context.Context) (winprovision.PreflightReport, error) {
	return winprovision.PreflightReport{}, winprovision.ErrUnsupported
}
