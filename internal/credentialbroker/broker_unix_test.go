//go:build linux || darwin

package credentialbroker

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/testutil"
)

func brokerSocketFixture(t *testing.T) Config {
	t.Helper()
	if os.Getuid() == 0 {
		t.Skip("broker fixture requires a non-root OS identity and access group")
	}
	temp, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(temp, 0710); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(temp, "ipc")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, os.ModeSetgid|0710); err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(dir)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode()&os.ModeSetgid == 0 {
		t.Skip("filesystem does not retain setgid directory mode")
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Gid == 0 {
		t.Skip("fixture requires a non-root Unix access group")
	}
	path := filepath.Join(dir, "b.sock")
	if len(path) > 100 {
		t.Skip("test temporary directory exceeds portable Unix socket length")
	}
	cfg := Config{SocketPath: path, BrokerUID: os.Getuid(), ControllerUID: os.Getuid() + 1, SocketGID: int(stat.Gid)}
	if err := verifySocketDirectory(cfg); err != nil {
		t.Skipf("test runtime cannot attest controller path traversal: %v", err)
	}
	return cfg
}

func TestBrokerRequiresIndependentPrincipalAndAccessGroup(t *testing.T) {
	cfg := brokerSocketFixture(t)
	if err := validateConfig(cfg, true); err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*Config){
		func(c *Config) { c.BrokerUID = c.ControllerUID },
		func(c *Config) { c.BrokerUID = 0 },
		func(c *Config) { c.SocketGID = 0 },
		func(c *Config) { c.SocketPath = filepath.Dir(c.SocketPath) + "/../ipc/b.sock" },
		func(c *Config) { c.ControllerUID = c.BrokerUID },
	} {
		bad := cfg
		change(&bad)
		if err := validateConfig(bad, true); err == nil {
			t.Fatalf("unsafe broker configuration accepted: %#v", bad)
		}
	}
	if err := validateConfig(cfg, false); !errors.Is(err, ErrIdentity) {
		t.Fatalf("broker process impersonated controller: %v", err)
	}
}

func TestBrokerRejectsUnsafeRuntimeDirectory(t *testing.T) {
	for _, mode := range []os.FileMode{0700, 0711, 0730, 0755, os.ModeSetgid | 0720} {
		t.Run(mode.String(), func(t *testing.T) {
			cfg := brokerSocketFixture(t)
			if err := os.Chmod(filepath.Dir(cfg.SocketPath), mode); err != nil {
				t.Fatal(err)
			}
			if err := verifySocketDirectory(cfg); !errors.Is(err, ErrIdentity) {
				t.Fatalf("unsafe runtime mode %v accepted: %v", mode, err)
			}
		})
	}
	cfg := brokerSocketFixture(t)
	cfg.SocketGID++
	if err := verifySocketDirectory(cfg); !errors.Is(err, ErrIdentity) {
		t.Fatalf("unprovisioned access group accepted: %v", err)
	}
	cfg = brokerSocketFixture(t)
	if err := os.Chmod(filepath.Dir(filepath.Dir(cfg.SocketPath)), 0700); err != nil {
		t.Fatal(err)
	}
	if err := verifySocketDirectory(cfg); !errors.Is(err, ErrIdentity) {
		t.Fatalf("controller-inaccessible ancestor accepted: %v", err)
	}
}

func TestBrokerEndpointRequiresProtectedSocketPermissions(t *testing.T) {
	cfg := brokerSocketFixture(t)
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: cfg.SocketPath, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	if err := os.Chmod(cfg.SocketPath, 0666); err != nil {
		t.Fatal(err)
	}
	if _, err := verifySocketEndpoint(cfg); !errors.Is(err, ErrIdentity) {
		t.Fatalf("world-writable socket accepted: %v", err)
	}
	if err := os.Chmod(cfg.SocketPath, brokerSocketMode); err != nil {
		t.Fatal(err)
	}
	if _, err := verifySocketEndpoint(cfg); err != nil {
		t.Fatalf("broker-owned socket with access group rejected: %v", err)
	}
}

func TestListenerPermissionChangeDoesNotFollowReplacedPath(t *testing.T) {
	socketPath := shortTestSocketPath(t)
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: socketPath, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	listener.SetUnlinkOnClose(false)
	defer listener.Close()
	original := socketPath + ".original"
	if err := os.Rename(socketPath, original); err != nil {
		t.Fatal(err)
	}
	target := socketPath + ".target"
	if err := os.WriteFile(target, []byte("unchanged"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, socketPath); err != nil {
		t.Fatal(err)
	}
	created, err := os.Lstat(original)
	if err != nil {
		t.Fatal(err)
	}
	if err := chmodOwnedSocket(socketPath, created); !errors.Is(err, ErrIdentity) {
		t.Fatalf("replacement socket path was accepted: %v", err)
	}
	info, err := os.Stat(target)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("replacement symlink target permissions changed: %v / %v", info, err)
	}
	info, err = os.Lstat(original)
	if err != nil || info.Mode().Perm() != created.Mode().Perm() {
		t.Fatalf("rejected socket path changed original inode permissions: before=%v after=%v err=%v", created, info, err)
	}
}

func TestChmodOwnedSocketAppliesModeToBoundPath(t *testing.T) {
	socketPath := shortTestSocketPath(t)
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: socketPath, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	created, err := os.Lstat(socketPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := chmodOwnedSocket(socketPath, created); err != nil {
		t.Fatalf("broker-owned socket mode rejected: %v", err)
	}
	changed, err := os.Lstat(socketPath)
	if err != nil || !os.SameFile(created, changed) || changed.Mode().Perm() != brokerSocketMode {
		t.Fatalf("socket bound path mode not updated: info=%v err=%v", changed, err)
	}
}

func shortTestSocketPath(t *testing.T) string {
	t.Helper()
	dir, err := testutil.MkdirTemp("cm-broker-sock-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = testutil.RemoveAll(dir) })
	path := filepath.Join(dir, "broker.sock")
	if len(path) > 100 {
		t.Skip("project temporary directory exceeds portable Unix socket length")
	}
	return path
}

func TestBrokerRefusesActiveAndStaleSocketWithoutDeleting(t *testing.T) {
	cfg := brokerSocketFixture(t)
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: cfg.SocketPath, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	if err := requireVacantSocket(cfg.SocketPath); !errors.Is(err, ErrIdentity) {
		t.Fatalf("active socket was eligible for replacement: %v", err)
	}
	listener.SetUnlinkOnClose(false)
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	if err := requireVacantSocket(cfg.SocketPath); !errors.Is(err, ErrIdentity) {
		t.Fatalf("stale socket was eligible for racy unlink: %v", err)
	}
	if info, err := os.Lstat(cfg.SocketPath); err != nil || info.Mode()&os.ModeSocket == 0 {
		t.Fatalf("stale socket was modified: %v / %v", info, err)
	}
}

func TestBrokerSocketRefusesNonSocketAndReplacementDuringCleanup(t *testing.T) {
	cfg := brokerSocketFixture(t)
	if err := os.WriteFile(cfg.SocketPath, []byte("not a socket"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := requireVacantSocket(cfg.SocketPath); !errors.Is(err, ErrIdentity) {
		t.Fatalf("regular file was eligible for replacement: %v", err)
	}
	original, err := os.Lstat(cfg.SocketPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(cfg.SocketPath); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfg.SocketPath, []byte("replacement"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := removeOwnedSocket(cfg.SocketPath, original); !errors.Is(err, ErrIdentity) {
		t.Fatalf("cleanup removed replacement: %v", err)
	}
	if _, err := os.Stat(cfg.SocketPath); err != nil {
		t.Fatalf("cleanup removed replacement file: %v", err)
	}
}

func TestBrokerRejectsSameUIDPeerAndCleansUpOnCancel(t *testing.T) {
	cfg := brokerSocketFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 1)
	go func() { result <- ServeStatus(ctx, cfg) }()
	var conn net.Conn
	var err error
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		conn, err = net.DialTimeout("unix", cfg.SocketPath, 50*time.Millisecond)
		if err == nil {
			break
		}
		select {
		case serverErr := <-result:
			t.Fatalf("broker failed during startup: %v", serverErr)
		default:
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("broker did not accept connections: %v", err)
	}
	if _, err := verifySocketEndpoint(cfg); err != nil {
		t.Fatalf("broker endpoint not protected: %v", err)
	}
	if err := conn.SetDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if err := writeFrame(conn, request{Version: ProtocolVersion, Operation: "status"}); err != nil {
		t.Fatal(err)
	}
	var reply response
	if err := readFrame(conn, &reply); err == nil {
		t.Fatalf("same-UID broker client received privileged status: %#v", reply)
	}
	_ = conn.Close()
	cancel()
	select {
	case err := <-result:
		if err != nil {
			t.Fatalf("cancelled broker returned error: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("broker shutdown did not close pending handlers")
	}
	if _, err := os.Lstat(cfg.SocketPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("broker did not remove its owned socket on shutdown: %v", err)
	}
}

func TestBrokerHandlerUnblocksWhenServerStops(t *testing.T) {
	cfg := brokerSocketFixture(t)
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: cfg.SocketPath, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	client, err := net.Dial("unix", cfg.SocketPath)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	accepted, err := listener.AcceptUnix()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		serveConn(ctx, accepted, os.Getuid())
		close(done)
	}()
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("broker handler remained blocked after shutdown")
	}
}

func TestNativeBrokerStatusOnlyRejectsPrivilegedIPC(t *testing.T) {
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: shortTestSocketPath(t), Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	probe := func(value any, expectedReply bool) {
		t.Helper()
		client, err := net.Dial("unix", listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		defer client.Close()
		server, err := listener.AcceptUnix()
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan struct{})
		go func() { serveConnScoped(context.Background(), server, os.Getuid(), nil); close(done) }()
		defer func() { <-done }()
		if err := client.SetDeadline(time.Now().Add(time.Second)); err != nil {
			t.Fatal(err)
		}
		if err := writeFrame(client, value); err != nil {
			t.Fatal(err)
		}
		if expectedReply {
			var reply response
			err = readFrame(client, &reply)
			if err != nil || reply != (response{Version: ProtocolVersion, State: StatusNotReady}) {
				t.Fatalf("native broker returned unexpected reply: %#v, %v", reply, err)
			}
		} else {
			frame, err := readFramePayload(client)
			if err == nil || (!errors.Is(err, io.EOF) && !errors.Is(err, syscall.ECONNRESET)) {
				t.Fatalf("privileged IPC request received %d broker bytes: %v", len(frame), err)
			}
		}
	}
	probe(request{Version: ProtocolVersion, Operation: "status"}, true)
	probe(request{Version: ProtocolVersion, Operation: "credential.export"}, false)
	probe(request{Version: ProtocolVersion, Operation: "worker.admit"}, false)
	probe(signedScopedEnvelope(testScopedAuthority(), strings.Repeat("a", 32)), false)
}

type testScopedNonceStore struct {
	mu   sync.Mutex
	used map[[16]byte]bool
}

func (s *testScopedNonceStore) ConsumeOperationNonce(_ context.Context, _ OperationIdentity, nonce [16]byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.used[nonce] {
		return ErrOperationDenied
	}
	s.used[nonce] = true
	return nil
}

func testScopedAuthority() OperationAuthority {
	return OperationAuthority{
		Identity:             OperationIdentity{Controller: unixIdentity(os.Getuid()), Broker: unixIdentity(os.Getuid() + 1)},
		Scope:                OperationScope{Domain: "api", Account: "account", Name: "key"},
		Key:                  []byte(strings.Repeat("k", 32)),
		AuthorizedOperations: map[string]bool{OperationInspectScope: true},
	}
}

func signedScopedEnvelope(auth OperationAuthority, nonce string) OperationEnvelope {
	e := OperationEnvelope{
		Version: OperationEnvelopeVersion, Operation: OperationInspectScope,
		Identity: auth.Identity, Scope: auth.Scope, Nonce: nonce,
	}
	e.MAC = hex.EncodeToString(operationMAC(e, auth.Key))
	return e
}

func TestScopeInspectionEnvelopeIsSignedAndUnique(t *testing.T) {
	authority := testScopedAuthority()
	first, err := NewScopeInspectionEnvelope(authority)
	if err != nil {
		t.Fatal(err)
	}
	second, err := NewScopeInspectionEnvelope(authority)
	if err != nil {
		t.Fatal(err)
	}
	if first.Nonce == second.Nonce || first.Operation != OperationInspectScope || first.MAC == second.MAC {
		t.Fatalf("inspection envelopes do not have unique nonce binding: %#v, %#v", first, second)
	}
	if err := VerifyOperationEnvelope(first, authority); err != nil {
		t.Fatalf("signed inspection envelope rejected: %v", err)
	}
	authority.Key = []byte("weak")
	if _, err := NewScopeInspectionEnvelope(authority); !errors.Is(err, ErrOperationDenied) {
		t.Fatalf("weak signing key accepted: %v", err)
	}
}

func TestScopedBrokerAuthenticatesKernelPeerEnvelopeScopeAndReplay(t *testing.T) {
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: shortTestSocketPath(t), Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	trusted := testScopedAuthority()
	store := &testScopedNonceStore{used: make(map[[16]byte]bool)}
	policy := &scopedBrokerPolicy{authority: trusted, store: store}
	send := func(t *testing.T, frame []byte, peerUID int) (scopeInspectionResponse, error) {
		t.Helper()
		client, err := net.Dial("unix", listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		defer client.Close()
		server, err := listener.AcceptUnix()
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan struct{})
		go func() { serveConnScoped(context.Background(), server, peerUID, policy); close(done) }()
		defer func() { <-done }()
		if err := client.SetDeadline(time.Now().Add(time.Second)); err != nil {
			t.Fatal(err)
		}
		if _, err := client.Write(frame); err != nil {
			t.Fatal(err)
		}
		var reply scopeInspectionResponse
		err = readFrame(client, &reply)
		return reply, err
	}
	frame := func(t *testing.T, value any) []byte {
		t.Helper()
		var buf bytes.Buffer
		if err := writeFrame(&buf, value); err != nil {
			t.Fatal(err)
		}
		return buf.Bytes()
	}
	first := signedScopedEnvelope(trusted, strings.Repeat("a", 32))
	reply, err := send(t, frame(t, first), os.Getuid())
	if err != nil || reply.Version != ProtocolVersion || reply.State != StatusNotReady ||
		reply.Operation != OperationInspectScope || reply.Nonce != first.Nonce {
		t.Fatalf("valid inspection not acknowledged without a grant: %#v, %v", reply, err)
	}
	if _, err := send(t, frame(t, first), os.Getuid()); err == nil {
		t.Fatal("replayed scoped request was acknowledged")
	}
	for _, tc := range []struct {
		name   string
		mutate func(*OperationEnvelope)
	}{
		{"wrong-controller", func(e *OperationEnvelope) { e.Identity.Controller = "uid:99999" }},
		{"wrong-broker", func(e *OperationEnvelope) { e.Identity.Broker = "uid:99999" }},
		{"wrong-scope", func(e *OperationEnvelope) { e.Scope.Name = "other" }},
		{"unknown-operation", func(e *OperationEnvelope) { e.Operation = "scope.delete" }},
		{"tampered-mac", func(e *OperationEnvelope) { e.MAC = strings.Repeat("0", 64) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := signedScopedEnvelope(trusted, strings.Repeat("b", 32))
			tc.mutate(&e)
			if tc.name != "tampered-mac" {
				e.MAC = hex.EncodeToString(operationMAC(e, trusted.Key))
			}
			if _, err := send(t, frame(t, e), os.Getuid()); err == nil {
				t.Fatal("invalid scoped operation was acknowledged")
			}
		})
	}
	second := signedScopedEnvelope(trusted, strings.Repeat("c", 32))
	if _, err := send(t, frame(t, second), os.Getuid()+1); err == nil {
		t.Fatal("wrong kernel UID was accepted")
	}
	if _, err := send(t, frame(t, second), os.Getuid()); err != nil {
		t.Fatalf("rejected peer must not consume nonce: %v", err)
	}
	malformed := strings.Replace(string(frame(t, signedScopedEnvelope(trusted, strings.Repeat("d", 32)))[4:]),
		`"name":"key"`, `"name":"key","name":"other"`, 1)
	var encoded bytes.Buffer
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], uint32(len(malformed)))
	encoded.Write(header[:])
	encoded.WriteString(malformed)
	if _, err := send(t, encoded.Bytes(), os.Getuid()); err == nil {
		t.Fatal("duplicate nested scope field was accepted")
	}
	var oversized [4]byte
	binary.BigEndian.PutUint32(oversized[:], MaxFrameBytes+1)
	if _, err := send(t, oversized[:], os.Getuid()); err == nil {
		t.Fatal("oversized frame was accepted")
	}
}

func TestScopedBrokerRejectsMissingOrUnboundAuthority(t *testing.T) {
	if runtime.GOOS != "linux" {
		if err := ServeScopedOperations(context.Background(), Config{}, OperationAuthority{}, nil); !errors.Is(err, ErrUnsupported) {
			t.Fatalf("unsupported nonce storage enabled scoped broker: %v", err)
		}
		return
	}
	cfg := brokerSocketFixture(t)
	authority := testScopedAuthority()
	if err := ServeScopedOperations(context.Background(), cfg, authority, nil); !errors.Is(err, ErrOperationDenied) {
		t.Fatalf("missing durable nonce store was accepted: %v", err)
	}
	if err := ServeScopedOperations(context.Background(), cfg, authority, &DurableOperationNonceStore{}); !errors.Is(err, ErrOperationDenied) {
		t.Fatalf("envelope identity not bound to configured kernel principal: %v", err)
	}
	authority.Identity = OperationIdentity{Controller: unixIdentity(cfg.ControllerUID), Broker: unixIdentity(cfg.BrokerUID)}
	authority.AuthorizedOperations["credential.export"] = true
	if err := ServeScopedOperations(context.Background(), cfg, authority, &DurableOperationNonceStore{}); !errors.Is(err, ErrOperationDenied) {
		t.Fatalf("extra privileged operation accepted in transport policy: %v", err)
	}
	if _, err := InspectScope(context.Background(), cfg, signedScopedEnvelope(authority, strings.Repeat("a", 32))); !errors.Is(err, ErrIdentity) {
		t.Fatalf("untrusted controller identity was accepted: %v", err)
	}
}
