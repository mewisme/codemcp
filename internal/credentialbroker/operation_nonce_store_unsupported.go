//go:build !linux

package credentialbroker

import "context"

type DurableOperationNonceStore struct{}

func NewDurableOperationNonceStore(string, int) (*DurableOperationNonceStore, error) {
	return nil, ErrOperationDenied
}

func (*DurableOperationNonceStore) ConsumeOperationNonce(context.Context, OperationIdentity, [16]byte) error {
	return ErrOperationDenied
}
