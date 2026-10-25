//go:build !linux

package main

import (
	"context"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func serveScopedInspection(context.Context, credentialbroker.Config, scopedServerOptions) error {
	return credentialbroker.ErrUnsupported
}

func queryScopedInspection(context.Context, credentialbroker.Config, scopedServerOptions) (credentialbroker.Status, error) {
	return credentialbroker.Status{}, credentialbroker.ErrUnsupported
}
