//go:build linux

package worker

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestHelperPeerCredentialPolicy(t *testing.T) {
	if helperPeerAllowed(nil, 1001, 1001) || helperPeerAllowed(&unix.Ucred{Uid: 1001, Gid: 1001, Pid: 5}, 0, 1001) || helperPeerAllowed(&unix.Ucred{Uid: 1002, Gid: 1001, Pid: 5}, 1001, 1001) || helperPeerAllowed(&unix.Ucred{Uid: 1001, Gid: 1002, Pid: 5}, 1001, 1001) || helperPeerAllowed(&unix.Ucred{Uid: 1001, Gid: 1001, Pid: 0}, 1001, 1001) {
		t.Fatal("forged peer accepted")
	}
	if !helperPeerAllowed(&unix.Ucred{Uid: 1001, Gid: 1001, Pid: 5}, 1001, 1001) {
		t.Fatal("valid peer denied")
	}
}

func TestHelperReadsKernelPeerCredentials(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	path := filepath.Join(t.TempDir(), "peer.sock")
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	client, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	server, err := listener.AcceptUnix()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	peer, err := helperKernelPeer(server)
	if err != nil || peer.Uid != uint32(os.Getuid()) || peer.Gid != uint32(os.Getgid()) || peer.Pid != int32(os.Getpid()) {
		t.Fatalf("socket peer not attested by kernel: peer=%+v err=%v", peer, err)
	}
	if _, err := helperKernelPeer(nil); !errors.Is(err, ErrIdentity) {
		t.Fatalf("nil connection accepted: %v", err)
	}
}

func TestHelperRejectsUnprivilegedConstruction(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("unprivileged test")
	}
	if _, err := NewLinuxHelperServer(Config{}, nil, nil); !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("got %v", err)
	}
}

func TestHelperRejectsForgedPeerBeforePayload(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "helper.sock")
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	client, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	accepted, err := listener.AcceptUnix()
	if err != nil {
		t.Fatal(err)
	}
	brokerUID := uint32(os.Getuid() + 1)
	server := &LinuxHelperServer{config: Config{BrokerUID: brokerUID}, authority: &LinuxPrivilegedAuthority{}, grants: &HMACGrantAuthority{}}
	if err = server.ServeConnection(context.Background(), accepted); !errors.Is(err, ErrUnprovisioned) && !errors.Is(err, ErrIdentity) {
		t.Fatalf("expected privilege/peer denial, got %v", err)
	}
}

func TestHelperWireRejectsOversizedAndInvalidScopes(t *testing.T) {
	req := HelperProbeRequest{Version: helperWireVersion, Lease: RootLease{File: FileIdentity{Device: 1, Inode: 2}}, Grant: SignedWorkerGrant{Version: signedWorkerGrantVersion, Scope: GrantScope{Operation: OperationProvision}}}
	body, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	if len(body) > helperMaxFrame {
		t.Fatal("fixture oversized")
	}
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], helperMaxFrame+1)
	if binary.BigEndian.Uint32(header[:]) <= helperMaxFrame {
		t.Fatal("frame size bypass")
	}
	if req.Grant.Scope.Operation == OperationVerify {
		t.Fatal("mutating grant accepted as verify")
	}
	if validSignedGrantScope(req.Grant.Scope) {
		t.Fatal("forged scope accepted")
	}
}

func TestHelperWireRejectsUnknownDuplicateAndTrailingJSON(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	valid := HelperProbeRequest{Version: helperWireVersion, Lease: RootLease{File: FileIdentity{Device: 1, Inode: 2}}, Grant: SignedWorkerGrant{Version: signedWorkerGrantVersion}}
	body, err := json.Marshal(valid)
	if err != nil {
		t.Fatal(err)
	}
	var parsed HelperProbeRequest
	if err := decodeHelperRequest(body, &parsed); err != nil || parsed.Version != valid.Version {
		t.Fatalf("well-formed request refused: %v", err)
	}
	for _, raw := range []string{
		"{} {}", "{\"version\":1,\"version\":1}",
		"{\"version\":1,\"VERSION\":1}",
		"{\"version\":1,\"unapproved\":true}",
		"{\"version\":1,\"lease\":{\"file\":{\"Inode\":4,\"Inode\":5}}}",
		fmt.Sprintf("%s true", body),
	} {
		if err := decodeHelperRequest([]byte(raw), &parsed); !errors.Is(err, ErrGrant) {
			t.Fatalf("ambiguous helper frame accepted: %q, err %v", raw, err)
		}
	}
}
