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
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager, workspaceID, _ := newShellTestManager(t)
	identity := AgentIdentity{ID: "agent_ddaabbcc88112233", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	probeCalls := 0
	gate := &NativeBrokerGate{probe: func(context.Context, credentialbroker.Config) (credentialbroker.Status, error) {
		probeCalls++
		return credentialbroker.Status{Version: credentialbroker.ProtocolVersion, State: credentialbroker.StatusNotReady}, nil
	}}
	if err := manager.SetNativeAgentLauncher(&osNativeWorkerLauncher{readiness: gate}); err != nil {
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
	if err := gate.Check(context.Background()); !errors.Is(err, ErrProtectedBrokerNotReady) || !errors.Is(err, probeError) {
		t.Fatalf("lost broker transport failure: %v", err)
	}
	gate.probe = func(context.Context, credentialbroker.Config) (credentialbroker.Status, error) {
		return credentialbroker.Status{Version: credentialbroker.ProtocolVersion + 1, State: "READY"}, nil
	}
	if err := gate.Check(context.Background()); !errors.Is(err, ErrProtectedBrokerNotReady) || !strings.Contains(err.Error(), "version") {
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
