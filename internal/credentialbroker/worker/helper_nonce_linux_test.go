//go:build linux

package worker

import (
	"bytes"
	"context"
	"errors"
	"os"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func TestRootHelperNonceRequiresPrivilegedRootOwnedStore(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if os.Getuid() == 0 {
		t.Skip("root-only provisioning must be exercised in an isolated, preprovisioned namespace")
	}
	store, err := NewRootHelperNonceStore(t.TempDir())
	if store != nil || !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("unprivileged helper opened privileged replay store: %+v %v", store, err)
	}
	proof := &RootHelperNonceStore{directory: t.TempDir()}
	identity := credentialbroker.OperationIdentity{Controller: "uid:3001", Broker: "uid:3002"}
	if err := proof.ConsumeOperationNonce(context.Background(), identity, [16]byte{1}); !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("unprivileged helper consumed privileged nonce: %v", err)
	}
	key := bytes.Repeat([]byte{0x71}, 32)
	if _, err := NewRootHelperGrantAuthority(key, 3002, 3001, proof); !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("unprivileged helper constructed grant authority: %v", err)
	}
	if _, err := NewRootHelperGrantAuthority(key[:16], 3002, 3001, proof); !errors.Is(err, ErrGrant) {
		t.Fatalf("short key accepted: %v", err)
	}
	if _, err := NewRootHelperGrantAuthority(key, 3002, 3002, proof); !errors.Is(err, ErrGrant) {
		t.Fatalf("shared principals accepted: %v", err)
	}
	if _, err := NewRootHelperGrantAuthority(key, 3002, 3001, nil); !errors.Is(err, ErrGrant) {
		t.Fatalf("missing replay store accepted: %v", err)
	}
}
