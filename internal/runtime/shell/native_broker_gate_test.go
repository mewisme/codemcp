package shell

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func TestNativeBrokerGateRejectsReadinessOnlyAndForgedReadyStatus(t *testing.T) {
	for _, state := range []string{credentialbroker.StatusNotReady, "READY", "ready", ""} {
		t.Run(state, func(t *testing.T) {
			calls := 0
			gate := &NativeBrokerGate{probe: func(_ context.Context, _ credentialbroker.Config) (credentialbroker.Status, error) {
				calls++
				return credentialbroker.Status{Version: credentialbroker.ProtocolVersion, State: state}, nil
			}}
			for i := 0; i < 2; i++ {
				if err := gate.Check(context.Background()); !errors.Is(err, ErrProtectedBrokerNotReady) {
					t.Fatalf("readiness status %q granted execution: %v", state, err)
				}
			}
			if calls != 2 {
				t.Fatalf("readiness was cached instead of checked for every attempt: %d", calls)
			}
		})
	}
}

func TestNativeAdmissionCloseBeforeStartCannotSpawnProcess(t *testing.T) {
	cmd := exec.Command("go", "version")
	fixture := &foregroundIsolationFixture{cmd: cmd}
	admission := &nativeAdmissionProcess{process: fixture}
	if err := admission.Close(); err != nil {
		t.Fatal(err)
	}
	if err := admission.Close(); err != nil {
		t.Fatalf("native admission double-close failed: %v", err)
	}
	if err := admission.Start(); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("closed native admission started a process: %v", err)
	}
	if cmd.Process != nil || fixture.closeCalls != 1 {
		t.Fatalf("native admission close raced with start: process=%v closeCalls=%d", cmd.Process, fixture.closeCalls)
	}
}

func TestUnreadyBrokerDoesNotClaimNativeWorkerOwnedRoot(t *testing.T) {
	if os.Getuid() <= 0 || os.Getgid() <= 0 {
		t.Skip("requires a non-root Unix controller")
	}
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager, workspaceID, _ := newShellTestManager(t)
	identity := AgentIdentity{ID: "agent_ddaabbcc88112233", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	probeCalls := 0
	gate := &NativeBrokerGate{probe: func(context.Context, credentialbroker.Config) (credentialbroker.Status, error) {
		probeCalls++
		return credentialbroker.Status{Version: credentialbroker.ProtocolVersion, State: credentialbroker.StatusNotReady}, nil
	}}
	workerUID, workerGID := uint32(os.Geteuid()+1), uint32(os.Getegid()+1)
	if workerUID == 0 || workerGID == 0 {
		t.Skip("no non-root worker principal available")
	}
	gate.config = credentialbroker.Config{ControllerUID: os.Getuid(), BrokerUID: int(workerUID) + 2}
	if err := manager.SetNativeAgentLauncher(&osNativeWorkerLauncher{principal: NativeWorkerPrincipal{UserID: workerUID, GroupID: workerGID}, readiness: gate}); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Exec(ctx, workspaceID, "echo forbidden"); !errors.Is(err, ErrProtectedBrokerNotReady) {
		t.Fatalf("native worker was admitted by an unready broker: %v", err)
	}
	if probeCalls != 1 {
		t.Fatalf("unready broker was not probed before native root claim: %d", probeCalls)
	}
	manager.mu.Lock()
	claim := manager.nativeRoots[identity.key()]
	manager.mu.Unlock()
	if claim != nil {
		t.Fatalf("unready broker incorrectly claimed a worker-owned root: %#v", claim)
	}
	root, err := ensureAgentEnvironmentRoot(identity)
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.CleanupAgentResources(identity); err != nil {
		t.Fatalf("operator-owned rejected root could not be cleaned: %v", err)
	}
	if _, err := os.Lstat(root); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rejected native command left private state: %v", err)
	}
}

func TestNativeBrokerGateFailsClosedOnVersionTransportAndCleanup(t *testing.T) {
	probeError := errors.New("unreachable independent broker")
	gate := &NativeBrokerGate{probe: func(context.Context, credentialbroker.Config) (credentialbroker.Status, error) {
		return credentialbroker.Status{}, probeError
	}}
	if err := gate.Check(context.Background()); !errors.Is(err, ErrProtectedBrokerNotReady) || !errors.Is(err, ErrBrokerStatusUnavailable) || strings.Contains(err.Error(), probeError.Error()) {
		t.Fatalf("broker transport error must be classified and redacted: %v", err)
	}
	gate.probe = func(context.Context, credentialbroker.Config) (credentialbroker.Status, error) {
		return credentialbroker.Status{Version: credentialbroker.ProtocolVersion + 1, State: "READY"}, nil
	}
	if err := gate.Check(context.Background()); !errors.Is(err, ErrProtectedBrokerNotReady) || !errors.Is(err, ErrBrokerProtocolIncompatible) {
		t.Fatalf("incompatible broker protocol did not fail closed: %v", err)
	}
	if err := gate.ReleaseNativeWorkerResources(context.Background(), AgentIdentity{}, "", NativeWorkerPrincipal{}); !errors.Is(err, ErrProtectedBrokerNotReady) {
		t.Fatalf("readiness-only broker accepted worker resource deletion: %v", err)
	}
	if err := (*NativeBrokerGate)(nil).Check(context.Background()); !errors.Is(err, ErrProtectedBrokerNotReady) {
		t.Fatalf("nil broker readiness was accepted: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := gate.Check(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("broker readiness ignored cancellation: %v", err)
	}
}

func TestNativeBrokerGateRejectsNilContextAndInFlightCancellation(t *testing.T) {
	called := false
	gate := &NativeBrokerGate{probe: func(ctx context.Context, _ credentialbroker.Config) (credentialbroker.Status, error) {
		called = true
		return credentialbroker.Status{Version: credentialbroker.ProtocolVersion, State: "READY"}, nil
	}}
	var absentContext context.Context
	if err := gate.Check(absentContext); !errors.Is(err, ErrProtectedBrokerNotReady) || !errors.Is(err, ErrBrokerStatusUnavailable) || called {
		t.Fatalf("nil context was not denied before probe: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	gate.probe = func(context.Context, credentialbroker.Config) (credentialbroker.Status, error) {
		cancel()
		return credentialbroker.Status{Version: credentialbroker.ProtocolVersion, State: "READY"}, nil
	}
	if err := gate.Check(ctx); !errors.Is(err, ErrProtectedBrokerNotReady) || !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled probe accepted forged READY: %v", err)
	}
	gate.probe = func(context.Context, credentialbroker.Config) (credentialbroker.Status, error) {
		return credentialbroker.Status{Version: credentialbroker.ProtocolVersion, State: "READY-with-private-secret"}, nil
	}
	if err := gate.Check(context.Background()); !errors.Is(err, ErrBrokerWorkerGrantUnavailable) || strings.Contains(err.Error(), "private-secret") {
		t.Fatalf("untrusted state leaked or granted readiness: %v", err)
	}
}

func TestNativeAdmissionRejectsMissingBrokerAndReplayedReady(t *testing.T) {
	for _, probe := range []func(context.Context, credentialbroker.Config) (credentialbroker.Status, error){
		func(context.Context, credentialbroker.Config) (credentialbroker.Status, error) {
			return credentialbroker.Status{}, os.ErrNotExist
		},
		func(context.Context, credentialbroker.Config) (credentialbroker.Status, error) {
			return credentialbroker.Status{Version: credentialbroker.ProtocolVersion, State: "READY"}, nil
		},
	} {
		gate := &NativeBrokerGate{probe: probe}
		if err := gate.Check(context.Background()); !errors.Is(err, ErrProtectedBrokerNotReady) {
			t.Fatalf("unavailable or replayed broker readiness admitted worker: %v", err)
		}
		if err := gate.ProvisionNativeWorkerRoot(context.Background(), AgentProcessRequest{}, NativeWorkerPrincipal{}); !errors.Is(err, ErrProtectedBrokerNotReady) {
			t.Fatalf("unavailable helper was treated as worker-root provisioner: %v", err)
		}
	}
}

func TestNativeAdmissionPreflightRejectsSameUIDAndNilContext(t *testing.T) {
	launcher := &osNativeWorkerLauncher{principal: NativeWorkerPrincipal{UserID: uint32(os.Geteuid()), GroupID: uint32(os.Getegid())}, readiness: &NativeBrokerGate{}}
	var missingContext context.Context
	if err := launcher.CheckNativeAdmission(missingContext); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("nil context permitted native readiness: %v", err)
	}
	if err := launcher.CheckNativeAdmission(context.Background()); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("same-UID worker admitted to native readiness: %v", err)
	}
}

func TestForgedBrokerReadinessCannotFallBackToSameUserExecution(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager, workspaceID, _ := newShellTestManager(t)
	uid, gid := uint32(os.Geteuid()), uint32(os.Getegid())
	worker := NativeWorkerPrincipal{UserID: uid + 1, GroupID: gid + 1}
	gate := &NativeBrokerGate{
		config: credentialbroker.Config{BrokerUID: int(uid + 2), ControllerUID: int(uid + 3), SocketGID: int(gid + 4)},
		probe: func(context.Context, credentialbroker.Config) (credentialbroker.Status, error) {
			return credentialbroker.Status{Version: credentialbroker.ProtocolVersion, State: "READY"}, nil
		},
	}
	if err := manager.SetNativeAgentLauncher(&osNativeWorkerLauncher{principal: worker, readiness: gate}); err != nil {
		t.Fatal(err)
	}
	ctx := agentTestContext("agent_ace01234babe5678", 1)
	cleanupRejectedNativeAgentFixture(t, ctx)
	if _, err := manager.Exec(ctx, workspaceID, "echo unauthorized"); !errors.Is(err, ErrProtectedBrokerNotReady) {
		t.Fatalf("forged READY allowed foreground native worker or fallback: %v", err)
	}
	processes := NewProcessManager(manager.workspaces, manager)
	if _, err := processes.Start(ctx, workspaceID, "echo unauthorized"); !errors.Is(err, ErrAgentProcessIsolationUnavailable) {
		t.Fatalf("forged READY allowed background native worker or fallback: %v", err)
	}
	if state, err := processes.StatusContext(ctx, workspaceID, ""); err != nil || len(state) != 0 {
		t.Fatalf("rejected background worker was registered: %v %#v", err, state)
	}
}
