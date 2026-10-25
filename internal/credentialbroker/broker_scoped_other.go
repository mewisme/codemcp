//go:build !linux && !darwin

package credentialbroker

import "context"

func ServeScopedOperations(context.Context, Config, OperationAuthority, *DurableOperationNonceStore) error {
	return ErrUnsupported
}

func InspectScope(context.Context, Config, OperationEnvelope) (Status, error) {
	return Status{}, ErrUnsupported
}
