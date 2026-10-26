//go:build linux

package credentialbroker

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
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
	Config      Config
	Authority   OperationAuthority
	StoreDir    string
	Envelope    OperationEnvelope
	Action      string
	ExpectedUID uint32
	ExpectedGID uint32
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
	groups, err := os.Getgroups()
	if err != nil {
		t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: cannot inspect process groups: %v", err)
	}
	if err := validateRootlessSupplementaryGroups(groups); err != nil {
		t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: %v", err)
	}
	if os.Getuid() != int(message.ExpectedUID) || os.Geteuid() != int(message.ExpectedUID) ||
		os.Getgid() != int(message.ExpectedGID) || os.Getegid() != int(message.ExpectedGID) {
		t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: helper %s ran under %d/%d instead of distinct kernel identity %d/%d", role, os.Geteuid(), os.Getegid(), message.ExpectedUID, message.ExpectedGID)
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
	case "native-broker":
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		if err := ServeStatus(ctx, message.Config); err != nil {
			t.Fatal(err)
		}
	case "forged-ready":
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: message.Config.SocketPath, Net: "unix"})
		if err != nil {
			t.Fatal(err)
		}
		defer listener.Close()
		if err := os.Chmod(message.Config.SocketPath, brokerSocketMode); err != nil {
			t.Fatal(err)
		}
		closeOnCancel := context.AfterFunc(ctx, func() { _ = listener.Close() })
		defer closeOnCancel()
		for {
			conn, err := listener.AcceptUnix()
			if err != nil {
				if ctx.Err() != nil {
					return
				}
				t.Fatal(err)
			}
			_ = conn.SetDeadline(time.Now().Add(time.Second))
			if _, err := readFramePayload(conn); err == nil {
				_ = writeFrame(conn, response{Version: ProtocolVersion, State: "READY"})
			}
			_ = conn.Close()
		}
	case "controller":
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		switch message.Action {
		case "status":
			status, err := QueryStatus(ctx, message.Config)
			if err != nil || status != (Status{Version: ProtocolVersion, State: StatusNotReady}) {
				t.Fatalf("native broker returned unexpected readiness or privilege: %v, %#v", err, status)
			}
		case "forged-ready-status":
			if status, err := QueryStatus(ctx, message.Config); !errors.Is(err, ErrProtocol) {
				t.Fatalf("kernel-authenticated forged READY status was accepted or rejected for the wrong reason: status=%#v err=%v", status, err)
			}
		case "inspect":
			status, err := InspectScope(ctx, message.Config, message.Envelope)
			if err != nil || status != (Status{Version: ProtocolVersion, State: StatusNotReady}) {
				t.Fatalf("scope inspection failed: %v, %#v", err, status)
			}
		case "replay":
			if status, err := InspectScope(ctx, message.Config, message.Envelope); err == nil {
				t.Fatalf("replayed inspection acknowledged: %#v", status)
			}
		case "unknown", "foreign", "foreign-status", "scope-on-native", "privileged":
			conn, err := net.DialTimeout("unix", message.Config.SocketPath, time.Second)
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			if err := conn.SetDeadline(time.Now().Add(time.Second)); err != nil {
				t.Fatal(err)
			}
			var frame any = message.Envelope
			if message.Action == "privileged" {
				frame = request{Version: ProtocolVersion, Operation: "credential.export"}
			} else if message.Action == "foreign-status" {
				frame = request{Version: ProtocolVersion, Operation: "status"}
			}
			if err := writeFrame(conn, frame); err != nil {
				t.Fatal(err)
			}
			responseBytes, err := readFramePayload(conn)
			if err == nil || (!errors.Is(err, io.EOF) && !errors.Is(err, syscall.ECONNRESET)) {
				t.Fatalf("unauthorized native or signed operation returned %d bytes: %v", len(responseBytes), err)
			}
		case "peer-mismatch":
			if status, err := InspectScope(ctx, message.Config, message.Envelope); !errors.Is(err, ErrIdentity) {
				t.Fatalf("replaced socket accepted: status=%#v err=%v", status, err)
			}
		case "kernel-permission-denied":
			conn, err := net.DialTimeout("unix", message.Config.SocketPath, time.Second)
			if err == nil {
				conn.Close()
			}
			if !errors.Is(err, syscall.EACCES) && !errors.Is(err, syscall.EPERM) {
				t.Fatalf("kernel allowed unauthorized Unix socket access: %v", err)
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
	message.ExpectedUID, message.ExpectedGID = uid, gid
	cmd := exec.Command(binary, "-test.run=^TestScopedBrokerProcessHelper$")
	root := filepath.Dir(binary)
	cmd.Env = []string{"_CM_BROKER_PROCESS_TEST_ROLE=" + role, "CM_CONFIG_DIR=" + filepath.Join(root, "test-config"), "HOME=" + root, "TMPDIR=" + root}
	cmd.Dir = "/"
	cmd.SysProcAttr = brokerProcessCredential(uid, gid)
	cmd.Stdin = brokerProcessInput(t, message)
	return cmd
}

func TestScopedBrokerRealProcessAuthenticatedUnixIPC(t *testing.T) {
	if os.Getenv("CM_BROKER_CROSS_UID_TEST") != "1" {
		if os.Getenv("CM_BROKER_ROOTLESS_REQUIRED") == "1" {
			t.Fatal("ROOTLESS_E2E NOT_VERIFIED: CM_BROKER_CROSS_UID_TEST=1 is required for authenticated cross-UID IPC acceptance")
		}
		t.Skip("ROOTLESS_E2E NOT_VERIFIED: opt in with CM_BROKER_CROSS_UID_TEST=1 inside a preprovisioned rootless namespace mapping UID/GID 0..3 to distinct nonroot outside IDs")
	}
	requireRootlessBrokerNamespace(t, 0, 1, 2, 3)
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	root := t.TempDir()
	if err := os.Chmod(filepath.Dir(root), 0711); err != nil {
		t.Fatal(err)
	}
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
		t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: cannot provision broker directory: %v", err)
	}
	if err := os.Chmod(socketDir, os.ModeSetgid|0710); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(nonceDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(nonceDir, 1, 1); err != nil {
		t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: cannot provision nonce directory: %v", err)
	}
	cfg := Config{SocketPath: filepath.Join(socketDir, "broker.sock"), BrokerUID: 1, ControllerUID: 2, SocketGID: 3}
	if len(cfg.SocketPath) > 100 {
		t.Fatal("ROOTLESS_E2E NOT_VERIFIED: Unix socket path too long in this checkout")
	}
	if err := verifySocketDirectory(cfg); err != nil {
		t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: cannot attest socket ancestors: %v", err)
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
	brokerRole := "broker"
	var brokerOutput bytes.Buffer
	start := func() {
		t.Helper()
		brokerOutput.Reset()
		broker = brokerProcessCommand(t, binary, brokerRole, message, 1, 1)
		broker.Stdout = &brokerOutput
		broker.Stderr = &brokerOutput
		if err := broker.Start(); err != nil {
			t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: cannot launch distinct kernel UID in rootless namespace: %v", err)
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
	deniedCmd := brokerProcessCommand(t, binary, "controller", scopedProcessMessage{Config: cfg, Action: "kernel-permission-denied"}, 2, 2)
	if output, err := deniedCmd.CombinedOutput(); err != nil {
		t.Fatalf("kernel socket DAC probe failed: %v: %s", err, output)
	}
	t.Log("ROOTLESS_E2E unix_socket UID=2 GID=2 kernel_connect=EACCES")
	first := signed(strings.Repeat("a", 32))
	controller("inspect", first)
	controller("replay", first)
	badMAC := signed(strings.Repeat("5", 32))
	badMAC.MAC = strings.Repeat("0", len(badMAC.MAC))
	controller("replay", badMAC)
	controller("inspect", signed(badMAC.Nonce))
	wrongScope := signed(strings.Repeat("6", 32))
	wrongScope.Scope.Account = "other-account"
	wrongScope.MAC = hex.EncodeToString(operationMAC(wrongScope, key))
	controller("replay", wrongScope)
	controller("inspect", signed(wrongScope.Nonce))
	foreign := signed(strings.Repeat("b", 32))
	foreignCmd := brokerProcessCommand(t, binary, "controller", scopedProcessMessage{Config: cfg, Action: "foreign", Envelope: foreign}, 3, 3)
	if output, err := foreignCmd.CombinedOutput(); err != nil {
		t.Fatalf("untrusted kernel UID probe failed: %v: %s", err, output)
	}
	foreignStatus := brokerProcessCommand(t, binary, "controller", scopedProcessMessage{Config: cfg, Action: "foreign-status"}, 3, 3)
	if output, err := foreignStatus.CombinedOutput(); err != nil {
		t.Fatalf("untrusted kernel UID queried scoped broker: %v: %s", err, output)
	}
	t.Log("ROOTLESS_E2E unix_socket group_member_UID=3 kernel_connect=ALLOWED broker_peer_auth=DENIED")
	controller("inspect", foreign)
	workerReplay := brokerProcessCommand(t, binary, "controller", scopedProcessMessage{Config: cfg, Action: "foreign", Envelope: first}, 3, 3)
	if output, err := workerReplay.CombinedOutput(); err != nil {
		t.Fatalf("worker signed replay probe failed: %v: %s", err, output)
	}
	brokerPeer := signed(strings.Repeat("8", 32))
	brokerPeerCmd := brokerProcessCommand(t, binary, "controller", scopedProcessMessage{Config: cfg, Action: "foreign", Envelope: brokerPeer}, 1, 1)
	if output, err := brokerPeerCmd.CombinedOutput(); err != nil {
		t.Fatalf("broker same-UID peer probe failed: %v: %s", err, output)
	}
	controller("inspect", brokerPeer)
	t.Log("ROOTLESS_E2E worker_signed_replay=DENIED same_broker_UID_signed_operation=DENIED nonce_unconsumed=VERIFIED")
	unknown := signed(strings.Repeat("c", 32))
	unknown.Operation = "scope.erase"
	unknown.MAC = hex.EncodeToString(operationMAC(unknown, key))
	controller("unknown", unknown)
	controller("privileged", OperationEnvelope{})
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
	for restart, nonce := range []string{"g", "h"} {
		start()
		controller("replay", first)
		controller("inspect", signed(strings.Repeat(nonce, 32)))
		stop()
		t.Logf("ROOTLESS_E2E scoped_broker_restart=%d persisted_nonce_replay=DENIED fresh_signed_scope=ALLOWED", restart+1)
	}
	brokerRole = "native-broker"
	start()
	controller("status", OperationEnvelope{})
	controller("scope-on-native", signed(strings.Repeat("9", 32)))
	controller("privileged", OperationEnvelope{})
	foreignNative := brokerProcessCommand(t, binary, "controller", scopedProcessMessage{Config: cfg, Action: "foreign", Envelope: signed(strings.Repeat("7", 32))}, 3, 3)
	if output, err := foreignNative.CombinedOutput(); err != nil {
		t.Fatalf("native broker accepted unauthorized kernel peer: %v: %s", err, output)
	}
	foreignNativeStatus := brokerProcessCommand(t, binary, "controller", scopedProcessMessage{Config: cfg, Action: "foreign-status"}, 3, 3)
	if output, err := foreignNativeStatus.CombinedOutput(); err != nil {
		t.Fatalf("native broker exposed status to unauthorized kernel peer: %v: %s", err, output)
	}
	t.Log("ROOTLESS_E2E native_broker authorized_status=NOT_READY signed_scope=DENIED credential_export=DENIED worker_UID=3=DENIED")
	stop()
	brokerRole = "forged-ready"
	start()
	controller("forged-ready-status", OperationEnvelope{})
	t.Log("ROOTLESS_E2E forged_broker_UID=1 valid_socket_metadata=YES READY_status=DENIED")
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
