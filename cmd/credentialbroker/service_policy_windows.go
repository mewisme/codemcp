//go:build windows

package main

import (
	"context"

	"go.mewis.me/codemcp/internal/credentialbroker/windowsipc"
)

func runServicePolicy(ctx context.Context, path string) error {
	return windowsipc.ServeServicePolicy(ctx, path)
}
