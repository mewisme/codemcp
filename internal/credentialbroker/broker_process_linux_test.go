//go:build linux

package credentialbroker

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

type scopedProcessMessage struct {
	Config    Config
	Authority OperationAuthority
	StoreDir  string
	Envelope  OperationEnvelope
	Action    string
}

func TestScopedBrokerProcessHelper(t *testing.T) {
	role := os.Getenv("_CM_BROKER_PROCESS_TEST_ROLE")
	if role == "" {
		t.Skip("only executed by the cross-UID process integration fixture")
	}
	var message scopedProcessMessage
	if err := json.NewDecoder(os.Stdin).Decode(&message); err != nil {
		t.Fatal(err)
	}
	switch role {
	case "broker":
		store, err := NewDurableOperationNonceStore(message.StoreDir, message.Config.BrokerUID)
		if err != nil {
			t.Fatal(err)
		}
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		if err := ServeScopedOperations(ctx, message.Config, message.Authority, store); err != nil {
			t.Fatal(err)
		}
	case "controller":
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		switch message.Action {
		case "inspect":
			status, err := InspectScope(ctx, message.Config, message.Envelope)
			if err != nil || status != (Status{Version: ProtocolVersion, State: StatusNotReady}) {
				t.Fatalf("scope inspection failed: %v, %#v", err, status)
			}
		case "replay":
			if status, err := InspectScope(ctx, message.Config, message.Envelope); err == nil {
				t.Fatalf("replayed inspection acknowledged: %#v", status)
			}
		case "unknown", "foreign":
			conn, err := net.DialTimeout("unix", message.Config.SocketPath, time.Second)
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			if err := conn.SetDeadline(time.Now().Add(time.Second)); err != nil {
				t.Fatal(err)
			}
			if err := writeFrame(conn, message.Envelope); err != nil {
				t.Fatal(err)
			}
			var reply scopeInspectionResponse
			if err := readFrame(conn, &reply); err == nil {
				t.Fatalf("unauthorized signed operation acknowledged: %#v", reply)
			}
		case "peer-mismatch":
			if status, err := InspectScope(ctx, message.Config, message.Envelope); !errors.Is(err, ErrIdentity) {
				t.Fatalf("replaced socket accepted: status=%#v err=%v", status, err)
			}
		case "disconnect":
			conn, err := net.DialTimeout("unix", message.Config.SocketPath, time.Second)
			if err != nil {
				t.Fatal(err)
			}
			if err := writeFrame(conn, message.Envelope); err != nil {
				conn.Close()
				t.Fatal(err)
			}
			if err := conn.Close(); err != nil {
				t.Fatal(err)
			}
		default:
			t.Fatalf("unrecognized fixture operation %q", message.Action)
		}
	default:
		t.Fatalf("unrecognized fixture role %q", role)
	}
}

func namespaceIDMapped(t *testing.T, path string, id uint64) (bool, bool) {
	t.Helper()
	contents, err := os.ReadFile(path)
	if err != nil {
		t.Skipf("cannot inspect namespace mappings: %v", err)
	}
	rootless := false
	mapped := false
	for _, line := range strings.Split(strings.TrimSpace(string(contents)), "\n") {
		var inside, outside, count uint64
		if _, err := fmt.Sscan(line, &inside, &outside, &count); err != nil {
			t.Skipf("unparseable namespace mapping %q: %v", line, err)
		}
		if inside == 0 && outside != 0 {
			rootless = true
		}
		if id >= inside && id-inside < count {
			mapped = true
		}
	}
	return mapped, rootless
}

func brokerProcessCredential(uid, gid uint32) *syscall.SysProcAttr {
	return &syscall.SysProcAttr{Credential: &syscall.Credential{
		Uid: uid, Gid: gid, NoSetGroups: true,
	}}
}

func brokerProcessInput(t *testing.T, message scopedProcessMessage) *bytes.Reader {
	t.Helper()
	data, err := json.Marshal(message)
	if err != nil {
		t.Fatal(err)
	}
	return bytes.NewReader(data)
}

func brokerProcessCommand(t *testing.T, binary, role string, message scopedProcessMessage, uid, gid uint32) *exec.Cmd {
	t.Helper()
	cmd := exec.Command(binary, "-test.run=^TestScopedBrokerProcessHelper$")
	cmd.Env = append(os.Environ(), "_CM_BROKER_PROCESS_TEST_ROLE="+role)
	cmd.SysProcAttr = brokerProcessCredential(uid, gid)
	cmd.Stdin = brokerProcessInput(t, message)
	return cmd
}

func TestScopedBrokerRealProcessAuthenticatedUnixIPC(t *testing.T) {
	if os.Getenv("CM_BROKER_CROSS_UID_TEST") != "1" {
		t.Skip("opt in with CM_BROKER_CROSS_UID_TEST=1 in an isolated rootless user namespace with mapped UIDs 0,1,2 and GIDs 0,1,3")
	}
	if os.Getuid() != 0 || os.Geteuid() != 0 {
		t.Skip("fixture requires namespace-local root for disposable UID/GID transitions; never elevates the host process")
	}
	for _, entry := range []struct {
		path string
		id   uint64
	}{
		{"/proc/self/uid_map", 0}, {"/proc/self/uid_map", 1}, {"/proc/self/uid_map", 2},
		{"/proc/self/gid_map", 0}, {"/proc/self/gid_map", 1}, {"/proc/self/gid_map", 3},
	} {
		mapped, rootless := namespaceIDMapped(t, entry.path, entry.id)
		if !mapped || !rootless {
			t.Skipf("rootless UID/GID mapping does not cover %s id %d", entry.path, entry.id)
		}
	}
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	base, err := filepath.Abs("../../.cm")
	if err != nil {
		t.Fatal(err)
	}
	root, err := os.MkdirTemp(base, "broker-process-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	if err := os.Chmod(root, 0711); err != nil {
		t.Fatal(err)
	}
	binary := filepath.Join(root, "broker-fixture.test")
	source, err := os.Open(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	target, err := os.OpenFile(binary, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0755)
	if err != nil {
		t.Fatal(err)
	}
	_, copyErr := io.Copy(target, source)
	closeErr := target.Close()
	if copyErr != nil || closeErr != nil {
		t.Fatalf("copy rootless fixture binary: %v / %v", copyErr, closeErr)
	}
	if err := os.Chmod(binary, 0755); err != nil {
		t.Fatal(err)
	}
	socketDir := filepath.Join(root, "socket")
	nonceDir := filepath.Join(root, "nonces")
	if err := os.Mkdir(socketDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(socketDir, 1, 3); err != nil {
		t.Skipf("namespace lacks disposable broker directory ownership: %v", err)
	}
	if err := os.Chmod(socketDir, os.ModeSetgid|0710); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(nonceDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(nonceDir, 1, 1); err != nil {
		t.Skipf("namespace lacks disposable nonce-store ownership: %v", err)
	}
	cfg := Config{SocketPath: filepath.Join(socketDir, "broker.sock"), BrokerUID: 1, ControllerUID: 2, SocketGID: 3}
	if len(cfg.SocketPath) > 100 {
		t.Skip("Unix socket path too long in this checkout")
	}
	if err := verifySocketDirectory(cfg); err != nil {
		t.Skipf("rootless namespace cannot attest socket ancestors: %v", err)
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	authority := OperationAuthority{
		Identity: OperationIdentity{Controller: unixIdentity(2), Broker: unixIdentity(1)},
		Scope:    OperationScope{Domain: "api", Account: "fixture", Name: "nonsecret"},
		Key:      key, AuthorizedOperations: map[string]bool{OperationInspectScope: true},
	}
	message := scopedProcessMessage{Config: cfg, Authority: authority, StoreDir: nonceDir}
	var broker *exec.Cmd
	var brokerOutput bytes.Buffer
	start := func() {
		t.Helper()
		brokerOutput.Reset()
		broker = brokerProcessCommand(t, binary, "broker", message, 1, 1)
		broker.Stdout = &brokerOutput
		broker.Stderr = &brokerOutput
		if err := broker.Start(); err != nil {
			t.Skipf("cannot launch distinct kernel UID in rootless namespace: %v", err)
		}
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := verifySocketEndpoint(cfg); err == nil {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		_ = broker.Process.Kill()
		_ = broker.Wait()
		t.Fatalf("broker never created authenticated endpoint: %s", brokerOutput.String())
	}
	stop := func() {
		t.Helper()
		if broker == nil {
			return
		}
		if err := broker.Process.Signal(os.Interrupt); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() { done <- broker.Wait() }()
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("broker shutdown: %v: %s", err, brokerOutput.String())
			}
		case <-time.After(4 * time.Second):
			_ = broker.Process.Kill()
			<-done
			t.Fatalf("broker did not shut down: %s", brokerOutput.String())
		}
		broker = nil
		if _, err := os.Lstat(cfg.SocketPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("broker did not remove owned socket: %v", err)
		}
	}
	t.Cleanup(func() {
		if broker != nil {
			_ = broker.Process.Kill()
			_ = broker.Wait()
		}
	})
	controller := func(action string, envelope OperationEnvelope) {
		t.Helper()
		payload := scopedProcessMessage{Config: cfg, Action: action, Envelope: envelope}
		cmd := brokerProcessCommand(t, binary, "controller", payload, 2, 3)
		output, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("kernel UID %d operation %s failed: %v: %s", 2, action, err, output)
		}
	}
	signed := func(nonce string) OperationEnvelope {
		t.Helper()
		e := OperationEnvelope{
			Version: OperationEnvelopeVersion, Operation: OperationInspectScope,
			Identity: authority.Identity, Scope: authority.Scope, Nonce: nonce,
		}
		e.MAC = hex.EncodeToString(operationMAC(e, key))
		return e
	}
	start()
	first := signed(strings.Repeat("a", 32))
	controller("inspect", first)
	controller("replay", first)
	foreign := signed(strings.Repeat("b", 32))
	foreignCmd := brokerProcessCommand(t, binary, "controller", scopedProcessMessage{Config: cfg, Action: "foreign", Envelope: foreign}, 0, 0)
	if output, err := foreignCmd.CombinedOutput(); err != nil {
		t.Fatalf("untrusted kernel UID probe failed: %v: %s", err, output)
	}
	controller("inspect", foreign)
	unknown := signed(strings.Repeat("c", 32))
	unknown.Operation = "scope.erase"
	unknown.MAC = hex.EncodeToString(operationMAC(unknown, key))
	controller("unknown", unknown)
	controller("inspect", signed(unknown.Nonce))
	controller("disconnect", signed(strings.Repeat("d", 32)))
	controller("inspect", signed(strings.Repeat("e", 32)))
	originalPath := cfg.SocketPath + ".original"
	if err := os.Rename(cfg.SocketPath, originalPath); err != nil {
		t.Fatal(err)
	}
	decoy, err := net.ListenUnix("unix", &net.UnixAddr{Name: cfg.SocketPath, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	decoy.SetUnlinkOnClose(false)
	if err := os.Chown(cfg.SocketPath, cfg.BrokerUID, cfg.SocketGID); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(cfg.SocketPath, brokerSocketMode); err != nil {
		t.Fatal(err)
	}
	if _, err := verifySocketEndpoint(cfg); err != nil {
		t.Fatalf("decoy must pass pathname metadata checks to exercise kernel peer identity: %v", err)
	}
	controller("peer-mismatch", signed(strings.Repeat("f", 32)))
	if err := decoy.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(cfg.SocketPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(originalPath, cfg.SocketPath); err != nil {
		t.Fatal(err)
	}
	controller("inspect", signed(strings.Repeat("f", 32)))
	stop()
	start()
	controller("replay", first)
	controller("inspect", signed(strings.Repeat("g", 32)))
	stop()
}

func TestScopedBrokerRejectsWrongNonceStorePrincipal(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("requires non-root process")
	}
	cfg := brokerSocketFixture(t)
	authority := testScopedAuthority()
	authority.Identity = OperationIdentity{Controller: unixIdentity(cfg.ControllerUID), Broker: unixIdentity(cfg.BrokerUID)}
	dir := testNonceDirectory(t)
	store, err := NewDurableOperationNonceStore(dir, os.Getuid())
	if err != nil {
		t.Fatal(err)
	}
	store.brokerUID++
	if err := ServeScopedOperations(context.Background(), cfg, authority, store); !errors.Is(err, ErrOperationDenied) {
		t.Fatalf("store owned by a different broker principal accepted: %v", err)
	}
	store.brokerUID--
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := ServeScopedOperations(context.Background(), cfg, authority, store); !errors.Is(err, ErrOperationDenied) {
		t.Fatalf("insecure nonce store accepted before listener startup: %v", err)
	}
}
