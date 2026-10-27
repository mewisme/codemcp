package main

import (
	"errors"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

var errScopedServiceUntrusted = errors.New("broker scoped inspection requires a preprovisioned protected principal, key and replay store")

type scopedServerOptions struct {
	KeyPath  string
	NonceDir string
	Scope    credentialbroker.OperationScope
}
