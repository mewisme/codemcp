//go:build windows

package main

import (
	"context"

	"go.mewis.me/codemcp/internal/credentialbroker/windowsipc"
)

func runService(ctx context.Context, cfg windowsipc.Config) error {
	return windowsipc.RunService(ctx, cfg)
}
