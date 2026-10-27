//go:build !windows

package main

import (
	"context"
	"io"

	"go.mewis.me/codemcp/internal/credentialbroker/provision"
)

func emitWindowsProvisioningInspection(context.Context, io.Writer, string) error {
	return provision.ErrUnsupported
}
