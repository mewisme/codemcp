//go:build linux

package worker

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestHelperTransportRejectsUnsafeEndpoints(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	dir := t.TempDir()
	path := filepath.Join(dir, "helper.sock")
	for _, candidate := range []string{"relative.sock", "/", "/tmp/../tmp/helper.sock", path} {
		if _, err := helperSocketIdentity(candidate, uint32(os.Getgid()+1), true); err == nil {
			t.Fatalf("accepted unsafe path %q", candidate)
		}
	}
	if _, err := NewLinuxHelperListener(path, uint32(os.Getgid()+1)); err == nil && os.Geteuid() != 0 {
		t.Fatal("unprivileged listener created")
	}
}

func TestHelperTransportRejectsMutatingAndMissingGrants(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, operation := range []Operation{"", OperationProvision, OperationRelease} {
		req := HelperProbeRequest{Version: helperWireVersion, Grant: SignedWorkerGrant{Version: signedWorkerGrantVersion, Scope: GrantScope{Operation: operation}, Nonce: "nonce"}}
		if err := VerifyViaLinuxHelper(context.Background(), "/nonexistent/helper.sock", 1234, req); !errors.Is(err, ErrGrant) {
			t.Fatalf("operation %q: %v", operation, err)
		}
	}
}

func TestHelperResponseRejectsAmbiguousFrames(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, body := range []string{`{"version":1,"version":1,"verified":true,"nonce":"x"}`, `{"version":1,"VERIFIED":false,"verified":true,"nonce":"x"}`, `{"version":1,"verified":true,"nonce":"x","extra":1}`, `{"version":1,"verified":true,"nonce":"x"} true`, `{}` + " {}"} {
		var response HelperProbeResponse
		if err := decodeHelperResponse([]byte(body), &response); !errors.Is(err, ErrGrant) {
			t.Fatalf("accepted %q: %v", body, err)
		}
	}
}

func TestHelperResponseBindsEntireRequest(t *testing.T) {
	first := []byte(`{"version":1,"grant":{"nonce":"same"},"lease":{"file":{"Inode":1}}}`)
	second := []byte(`{"version":1,"grant":{"nonce":"same"},"lease":{"file":{"Inode":2}}}`)
	if helperRequestDigest(first) == helperRequestDigest(second) {
		t.Fatal("different lease accepted under one response digest")
	}
	response := HelperProbeResponse{Version: helperWireVersion, Verified: true, Nonce: "same", RequestDigest: helperRequestDigest(first)}
	req := HelperProbeRequest{Grant: SignedWorkerGrant{Nonce: "same"}}
	if !validHelperResponse(response, req, first) || validHelperResponse(response, req, second) {
		t.Fatal("forged response could authorize a different lease")
	}
	response.RequestDigest = ""
	if validHelperResponse(response, req, first) {
		t.Fatal("legacy response without request binding accepted")
	}
}

func TestHelperTransportContextAndSpoofedPeer(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	req := HelperProbeRequest{Version: helperWireVersion, Grant: SignedWorkerGrant{Version: signedWorkerGrantVersion, Scope: GrantScope{Operation: OperationVerify}, Nonce: "x"}}
	if !errors.Is(VerifyViaLinuxHelper(ctx, "/socket", 1234, req), ErrGrant) {
		t.Fatal("cancelled transport proceeded")
	}
	path := filepath.Join(t.TempDir(), "socket")
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		c, e := listener.AcceptUnix()
		if e == nil {
			defer c.Close()
			time.Sleep(20 * time.Millisecond)
		}
	}()
	if _, err = helperSocketIdentity(path, uint32(os.Getgid()+1), true); err == nil {
		t.Fatal("accepted untrusted listener")
	}
}
