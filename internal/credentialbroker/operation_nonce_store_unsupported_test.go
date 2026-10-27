//go:build !linux && !darwin

package credentialbroker

import (
	"context"
	"errors"
	"testing"
)

func TestDurableOperationNonceStoreUnsupported(t *testing.T) {
	if _, err := NewDurableOperationNonceStore("/tmp/nonce", 123); !errors.Is(err, ErrOperationDenied) {
		t.Fatal(err)
	}
	if err := (*DurableOperationNonceStore)(nil).ConsumeOperationNonce(context.Background(), OperationIdentity{}, [16]byte{}); !errors.Is(err, ErrOperationDenied) {
		t.Fatal(err)
	}
}
