package credentialbroker

import (
	"context"
	"encoding/hex"
)

// OperationNonceConsumer must be implemented by the independently trusted
// broker with a durable, atomic uniqueness check. It must retain consumed
// nonces across service restarts and reject duplicates from concurrent peers.
// A process-local map is not sufficient for production authorization.
type OperationNonceConsumer interface {
	ConsumeOperationNonce(context.Context, OperationIdentity, [16]byte) error
}

// VerifySingleUseOperationEnvelope is a prerequisite for a future scoped
// operation endpoint, not a native-worker readiness or privilege grant.
// Successful verification does not authorize an OS principal or operation;
// broker-side peer identity and per-operation privilege checks remain required.
func VerifySingleUseOperationEnvelope(ctx context.Context, envelope OperationEnvelope, trusted OperationAuthority, consumer OperationNonceConsumer) error {
	if ctx == nil || consumer == nil || ctx.Err() != nil {
		return ErrOperationDenied
	}
	if err := VerifyOperationEnvelope(envelope, trusted); err != nil {
		return ErrOperationDenied
	}
	bytes, err := hex.DecodeString(envelope.Nonce)
	if err != nil || len(bytes) != 16 {
		return ErrOperationDenied
	}
	var nonce [16]byte
	copy(nonce[:], bytes)
	if err := consumer.ConsumeOperationNonce(ctx, trusted.Identity, nonce); err != nil || ctx.Err() != nil {
		return ErrOperationDenied
	}
	return nil
}
