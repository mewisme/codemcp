//go:build !linux && !darwin

package credentialbroker

import "context"

type DurableOperationNonceStore struct{}

func (*DurableOperationNonceStore) validateForBroker(int) error {
	return ErrOperationDenied
}

func NewDurableOperationNonceStore(string, int) (*DurableOperationNonceStore, error) {
	return nil, ErrOperationDenied
}

func (*DurableOperationNonceStore) ConsumeOperationNonce(context.Context, OperationIdentity, [16]byte) error {
	return ErrOperationDenied
}
