//go:build darwin

package main

import (
	"context"

	"go.mewis.me/codemcp/internal/credentialbroker/macipc"
)

func runServicePolicy(ctx context.Context, path string) error {
	return macipc.ServeBrokerPolicy(ctx, path)
}
