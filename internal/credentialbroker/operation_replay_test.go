package credentialbroker

import (
	"context"
	"encoding/hex"
	"errors"
	"testing"
)

type testDurableNonceConsumer struct {
	seen  map[[16]byte]bool
	calls int
	err   error
}

func (c *testDurableNonceConsumer) ConsumeOperationNonce(_ context.Context, _ OperationIdentity, nonce [16]byte) error {
	c.calls++
	if c.err != nil {
		return c.err
	}
	if c.seen[nonce] {
		return errors.New("duplicate nonce")
	}
	c.seen[nonce] = true
	return nil
}

func TestVerifySingleUseOperationEnvelopeFailsClosedForReplay(t *testing.T) {
	trusted := OperationAuthority{
		Identity:             OperationIdentity{Controller: "controller_1101", Broker: "broker_1102"},
		Scope:                OperationScope{Domain: "source", Account: "alpha", Name: "token"},
		Key:                  make([]byte, 32),
		AuthorizedOperations: map[string]bool{"state": true},
	}
	envelope := OperationEnvelope{Version: OperationEnvelopeVersion, Operation: "state", Identity: trusted.Identity,
		Scope: trusted.Scope, Nonce: "0102030405060708090a0b0c0d0e0f10"}
	envelope.MAC = hex.EncodeToString(operationMAC(envelope, trusted.Key))
	consumer := &testDurableNonceConsumer{seen: make(map[[16]byte]bool)}
	if err := VerifySingleUseOperationEnvelope(context.Background(), envelope, trusted, consumer); err != nil {
		t.Fatalf("authenticated first operation unexpectedly denied: %v", err)
	}
	if err := VerifySingleUseOperationEnvelope(context.Background(), envelope, trusted, consumer); !errors.Is(err, ErrOperationDenied) {
		t.Fatalf("replayed operation accepted: %v", err)
	}
	if consumer.calls != 2 {
		t.Fatalf("unexpected nonce consumer calls: %d", consumer.calls)
	}
	envelope.MAC = "0000000000000000000000000000000000000000000000000000000000000000"
	if err := VerifySingleUseOperationEnvelope(context.Background(), envelope, trusted, consumer); !errors.Is(err, ErrOperationDenied) || consumer.calls != 2 {
		t.Fatalf("invalid MAC reached nonce storage: err=%v calls=%d", err, consumer.calls)
	}
}

func TestVerifySingleUseOperationEnvelopeRequiresTrustedConsumer(t *testing.T) {
	if err := VerifySingleUseOperationEnvelope(context.Background(), OperationEnvelope{}, OperationAuthority{}, nil); !errors.Is(err, ErrOperationDenied) {
		t.Fatalf("missing replay guard accepted: %v", err)
	}
	var missingContext context.Context
	if err := VerifySingleUseOperationEnvelope(missingContext, OperationEnvelope{}, OperationAuthority{}, &testDurableNonceConsumer{}); !errors.Is(err, ErrOperationDenied) {
		t.Fatalf("missing context accepted: %v", err)
	}
}
