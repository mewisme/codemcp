package credentialbroker

import (
	"crypto/rand"
	"encoding/hex"
)

// NewScopeInspectionEnvelope signs a single-use, non-secret inspection request.
func NewScopeInspectionEnvelope(authority OperationAuthority) (OperationEnvelope, error) {
	if len(authority.Key) < 32 || !authority.AuthorizedOperations[OperationInspectScope] {
		return OperationEnvelope{}, ErrOperationDenied
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return OperationEnvelope{}, err
	}
	envelope := OperationEnvelope{
		Version:   OperationEnvelopeVersion,
		Operation: OperationInspectScope,
		Identity:  authority.Identity,
		Scope:     authority.Scope,
		Nonce:     hex.EncodeToString(nonce[:]),
	}
	envelope.MAC = hex.EncodeToString(operationMAC(envelope, authority.Key))
	if !validOperationFields(envelope) {
		return OperationEnvelope{}, ErrOperationDenied
	}
	return envelope, nil
}
