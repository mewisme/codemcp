package main

import "go.mewis.me/codemcp/internal/credentialbroker"

type scopedServerOptions struct {
	KeyPath  string
	NonceDir string
	Scope    credentialbroker.OperationScope
}
