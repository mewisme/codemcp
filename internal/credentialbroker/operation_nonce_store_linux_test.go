//go:build linux

package credentialbroker

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestDurableNonceStoreRejectsSharedFilesystemTypes(t *testing.T) {
	for _, kind := range []int64{0x01021997, 0x65735546, 0x6969, 0xff534d42, 0x517b, 0x5346544e} {
		if trustedNonceFilesystem(kind) || trustedNonceFilesystem(int64(int32(uint32(kind)))) {
			t.Fatalf("shared filesystem %#x accepted for durable replay markers", kind)
		}
	}
	for _, kind := range []int64{0xef53, 0x58465342, 0x9123683e} {
		if !trustedNonceFilesystem(kind) {
			t.Fatalf("local filesystem %#x incorrectly denied", kind)
		}
	}
}

func testNonceDirectory(t *testing.T) string {
	t.Helper()
	base, err := filepath.Abs("../../.cm")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(base, 0700); err != nil {
		t.Fatal(err)
	}
	root, err := os.MkdirTemp(base, "nonce-store-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	return root
}

func TestDurableOperationNonceStorePersistsAndSerializes(t *testing.T) {
	dir := testNonceDirectory(t)
	uid := os.Getuid()
	store, err := NewDurableOperationNonceStore(dir, uid)
	if err != nil {
		t.Fatal(err)
	}
	identity := OperationIdentity{Controller: "controller", Broker: "broker"}
	var nonce [16]byte
	nonce[0] = 99
	const contenders = 40
	var wg sync.WaitGroup
	var mu sync.Mutex
	success := 0
	for i := 0; i < contenders; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			err := store.ConsumeOperationNonce(context.Background(), identity, nonce)
			mu.Lock()
			defer mu.Unlock()
			if err == nil {
				success++
			} else if !errors.Is(err, ErrOperationDenied) {
				t.Errorf("unexpected error: %v", err)
			}
		}()
	}
	wg.Wait()
	if success != 1 {
		t.Fatalf("accepted %d concurrent replay attempts", success)
	}
	restarted, err := NewDurableOperationNonceStore(dir, uid)
	if err != nil {
		t.Fatal(err)
	}
	if err := restarted.ConsumeOperationNonce(context.Background(), identity, nonce); !errors.Is(err, ErrOperationDenied) {
		t.Fatalf("restart accepted duplicate: %v", err)
	}
	other := OperationIdentity{Controller: "controller2", Broker: "broker"}
	if err := restarted.ConsumeOperationNonce(context.Background(), other, nonce); err != nil {
		t.Fatalf("distinct identity denied: %v", err)
	}
}

func TestDurableOperationNonceStoreRejectsUnsafeDirectory(t *testing.T) {
	root := testNonceDirectory(t)
	uid := os.Getuid()
	bad := filepath.Join(root, "bad")
	if err := os.Mkdir(bad, 0777); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(bad, 0777); err != nil {
		t.Fatal(err)
	}
	if _, err := NewDurableOperationNonceStore(bad, uid); !errors.Is(err, ErrOperationDenied) {
		t.Fatalf("writable directory accepted: %v", err)
	}
	link := filepath.Join(root, "link")
	if err := os.Symlink(root, link); err != nil {
		t.Fatal(err)
	}
	if _, err := NewDurableOperationNonceStore(link, uid); !errors.Is(err, ErrOperationDenied) {
		t.Fatalf("symlink accepted: %v", err)
	}
	if _, err := NewDurableOperationNonceStore(root, uid+1); !errors.Is(err, ErrOperationDenied) {
		t.Fatalf("wrong identity accepted: %v", err)
	}
	if _, err := NewDurableOperationNonceStore(filepath.Join(root, "missing"), uid); !errors.Is(err, ErrOperationDenied) {
		t.Fatalf("missing directory accepted: %v", err)
	}
	store, err := NewDurableOperationNonceStore(root, uid)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(root, 0500); err != nil {
		t.Fatal(err)
	}
	if err := store.ConsumeOperationNonce(context.Background(), OperationIdentity{Controller: "controller", Broker: "broker"}, [16]byte{}); !errors.Is(err, ErrOperationDenied) {
		t.Fatalf("mutated permissions accepted: %v", err)
	}
}
