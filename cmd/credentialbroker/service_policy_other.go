//go:build !linux && !windows && !darwin

package main

import (
	"context"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func runServicePolicy(context.Context, string) error {
	return credentialbroker.ErrUnsupported
}
