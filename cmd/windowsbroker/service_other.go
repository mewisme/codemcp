//go:build !windows

package main

import (
	"context"

	"go.mewis.me/codemcp/internal/credentialbroker/windowsipc"
)

func runService(context.Context, windowsipc.Config) error { return windowsipc.ErrUnsupported }
