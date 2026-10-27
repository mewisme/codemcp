//go:build !linux && !darwin

package credentialbroker

import "context"

func ServeScopedOperations(context.Context, Config, OperationAuthority, *DurableOperationNonceStore) error {
	return ErrUnsupported
}

func InspectScope(context.Context, Config, OperationEnvelope) (Status, error) {
	return Status{}, ErrUnsupported
}

func ServeWorkerOperations(context.Context, Config, WorkerOperationHandler) error {
	return ErrUnsupported
}

func CallWorkerOperation(context.Context, Config, string, []byte) error { return ErrUnsupported }
