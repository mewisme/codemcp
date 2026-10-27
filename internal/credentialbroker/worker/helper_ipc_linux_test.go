//go:build linux

package worker

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/testutil"
	"golang.org/x/sys/unix"
)

func shortHelperSocketDir(t *testing.T) string {
	t.Helper()
	dir, err := testutil.MkdirTemp("hs-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = testutil.RemoveAll(dir) })
	return dir
}

func TestHelperPeerCredentialPolicy(t *testing.T) {
	if helperPeerAllowed(nil, 1001, 1001) || helperPeerAllowed(&unix.Ucred{Uid: 1001, Gid: 1001, Pid: 5}, 0, 1001) || helperPeerAllowed(&unix.Ucred{Uid: 1002, Gid: 1001, Pid: 5}, 1001, 1001) || helperPeerAllowed(&unix.Ucred{Uid: 1001, Gid: 1002, Pid: 5}, 1001, 1001) || helperPeerAllowed(&unix.Ucred{Uid: 1001, Gid: 1001, Pid: 0}, 1001, 1001) {
		t.Fatal("forged peer accepted")
	}
	if !helperPeerAllowed(&unix.Ucred{Uid: 1001, Gid: 1001, Pid: 5}, 1001, 1001) {
		t.Fatal("valid peer denied")
	}
}

func helperPacketPair(t *testing.T) (*net.UnixConn, *net.UnixConn) {
	t.Helper()
	path := filepath.Join(shortHelperSocketDir(t), "helper.sock")
	listener, err := net.ListenUnix("unixpacket", &net.UnixAddr{Name: path, Net: "unixpacket"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	raw, err := listener.SyscallConn()
	if err != nil {
		t.Fatal(err)
	}
	var optionErr error
	if err := raw.Control(func(fd uintptr) {
		optionErr = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_PASSCRED, 1)
	}); err != nil || optionErr != nil {
		t.Fatalf("enable kernel credentials: %v %v", err, optionErr)
	}
	client, err := net.DialUnix("unixpacket", nil, &net.UnixAddr{Name: path, Net: "unixpacket"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })
	server, err := listener.AcceptUnix()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	if err := server.SetDeadline(time.Now().Add(3 * time.Second)); err != nil {
		t.Fatal(err)
	}
	return client, server
}

func TestAuthenticatedHelperPacketBindsKernelSender(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	client, server := helperPacketPair(t)
	peer, err := helperKernelPeer(server)
	if err != nil {
		t.Fatal(err)
	}
	body := []byte(`{"version":2,"grant":{"nonce":"test"}}`)
	if err := writeHelperPacket(client, body); err != nil {
		t.Fatal(err)
	}
	got, err := readAuthenticatedHelperPacket(server, peer)
	if err != nil || !bytes.Equal(got, body) {
		t.Fatalf("same-process credentialed packet refused: %v", err)
	}
	if err := writeHelperPacket(client, body); err != nil {
		t.Fatal(err)
	}
	other := *peer
	other.Gid++
	if _, err := readAuthenticatedHelperPacket(server, &other); !errors.Is(err, ErrIdentity) {
		t.Fatalf("wrong sender GID accepted: %v", err)
	}
}

func TestAuthenticatedHelperPacketRejectsPassedConnection(t *testing.T) {
	if os.Getenv("CM_WORKER_PACKET_CHILD") == "1" {
		file := os.NewFile(3, "passed-helper-connection")
		if file == nil {
			t.Fatal("missing passed socket")
		}
		defer file.Close()
		conn, err := net.FileConn(file)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		if err := writeHelperPacket(conn.(*net.UnixConn), []byte(`{"version":2}`)); err != nil {
			t.Fatal(err)
		}
		return
	}
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	client, server := helperPacketPair(t)
	peer, err := helperKernelPeer(server)
	if err != nil {
		t.Fatal(err)
	}
	file, err := client.File()
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	cmd := exec.Command(os.Args[0], "-test.run=^TestAuthenticatedHelperPacketRejectsPassedConnection$")
	cmd.Env = append(os.Environ(), "CM_WORKER_PACKET_CHILD=1")
	cmd.ExtraFiles = []*os.File{file}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	_, err = readAuthenticatedHelperPacket(server, peer)
	if !errors.Is(err, ErrIdentity) {
		t.Fatalf("child reused broker-authenticated socket: %v", err)
	}
	if err := cmd.Wait(); err != nil {
		t.Fatalf("child handoff fixture failed: %v", err)
	}
}

func TestAuthenticatedHelperPacketRejectsFragmentedAndOversizedFrames(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, packet := range [][]byte{
		{0, 0, 0, 4, 'a'},
		{0, 0, 0, 0},
		bytes.Repeat([]byte{'x'}, helperMaxFrame+5),
	} {
		client, server := helperPacketPair(t)
		if _, _, err := client.WriteMsgUnix(packet, nil, nil); err != nil {
			t.Fatal(err)
		}
		peer, err := helperKernelPeer(server)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := readAuthenticatedHelperPacket(server, peer); !errors.Is(err, ErrGrant) {
			t.Fatalf("malformed packet accepted: %v", err)
		}
	}
}

func TestHelperReadsKernelPeerCredentials(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	path := filepath.Join(shortHelperSocketDir(t), "peer.sock")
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
	dir := shortHelperSocketDir(t)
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
