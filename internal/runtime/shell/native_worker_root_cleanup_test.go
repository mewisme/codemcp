package shell

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
)

type nativeWorkerRootFixture struct {
	rejectingNativeAgentLauncher
	remove         bool
	calls          int
	releasedTo     string
	releaseEntered chan struct{}
	releaseGate    <-chan struct{}
}

type blockingNativePreparationFixture struct {
	nativeWorkerRootFixture
	mu      sync.Mutex
	calls   int
	entered chan struct{}
	unblock chan struct{}
}

func (fixture *blockingNativePreparationFixture) PrepareForeground(_ context.Context, _ AgentProcessRequest, _ *exec.Cmd) (AgentProcessIsolation, error) {
	fixture.mu.Lock()
	fixture.calls++
	first := fixture.calls == 1
	fixture.mu.Unlock()
	if first {
		close(fixture.entered)
		<-fixture.unblock
	}
	return nil, ErrNativeAgentLauncherUnavailable
}

func (fixture *blockingNativePreparationFixture) PrepareBackground(ctx context.Context, request AgentProcessRequest, cmd *exec.Cmd) (AgentProcessIsolation, error) {
	return fixture.PrepareForeground(ctx, request, cmd)
}

func TestNativeWorkerProvisioningSerializesPerRootAndRespectsCleanupFence(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, _, _ := newShellTestManager(t)
	identity := AgentIdentity{ID: "agent_5647382910abcdef", Generation: 1}
	root, err := ensureAgentEnvironmentRoot(identity)
	if err != nil {
		t.Fatal(err)
	}
	fixture := &blockingNativePreparationFixture{
		nativeWorkerRootFixture: nativeWorkerRootFixture{remove: true, releasedTo: filepath.Join(t.TempDir(), "released")},
		entered:                 make(chan struct{}), unblock: make(chan struct{}),
	}
	if err := manager.claimNativeAgentRoot(identity, "workspace-a", root, fixture); err != nil {
		t.Fatal(err)
	}
	ctx := WithAgentIdentity(context.Background(), identity)
	request := AgentProcessRequest{WorkspaceID: "workspace-a", AgentRoot: root, Identity: identity}
	first := make(chan error, 1)
	go func() {
		_, prepareErr := manager.prepareNativeAgentProcess(ctx, request, &exec.Cmd{}, fixture, false)
		first <- prepareErr
	}()
	select {
	case <-fixture.entered:
	case <-time.After(3 * time.Second):
		t.Fatal("first native provisioning did not enter the broker")
	}
	secondStarted := make(chan struct{})
	second := make(chan error, 1)
	go func() {
		close(secondStarted)
		_, prepareErr := manager.prepareNativeAgentProcess(ctx, request, &exec.Cmd{}, fixture, true)
		second <- prepareErr
	}()
	<-secondStarted
	select {
	case err := <-second:
		t.Fatalf("simultaneous native provisioning bypassed the root lock: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	if err := manager.fenceAgentResources(identity); err != nil {
		t.Fatal(err)
	}
	close(fixture.unblock)
	if err := <-first; !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("first broker refusal lost: %v", err)
	}
	if err := <-second; !errors.Is(err, ErrAgentResourcesClosed) {
		t.Fatalf("fenced native root admitted another broker preparation: %v", err)
	}
	fixture.mu.Lock()
	calls := fixture.calls
	fixture.mu.Unlock()
	if calls != 1 {
		t.Fatalf("concurrent provisioning reached the protected broker %d times", calls)
	}
	if err := manager.releaseAgentEnvironment(context.Background(), identity); err != nil {
		t.Fatal(err)
	}
}

func (fixture *nativeWorkerRootFixture) ReleaseNativeWorkerRoot(_ context.Context, _ AgentIdentity, root string) error {
	fixture.calls++
	if fixture.releaseEntered != nil {
		close(fixture.releaseEntered)
	}
	if fixture.releaseGate != nil {
		<-fixture.releaseGate
	}
	if !fixture.remove {
		return nil
	}
	if fixture.releasedTo == "" {
		return errors.New("broker fixture has no isolated released-root destination")
	}
	return os.Rename(root, fixture.releasedTo)
}

func TestNativeAgentRootReleaseRequiresBrokerDeletionConfirmation(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, _, _ := newShellTestManager(t)
	identity := AgentIdentity{ID: "agent_bbccee1122334455", Generation: 1}
	root, err := ensureAgentEnvironmentRoot(identity)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	fixture := &nativeWorkerRootFixture{releasedTo: filepath.Join(t.TempDir(), "broker-released")}
	if err := manager.SetNativeAgentLauncher(fixture); err != nil {
		t.Fatal(err)
	}
	if err := manager.claimNativeAgentRoot(identity, "workspace-a", root, fixture); err != nil {
		t.Fatal(err)
	}
	if err := manager.SetNativeAgentLauncher(nil); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("native launcher changed while a worker root was active: %v", err)
	}
	if err := manager.fenceAgentResources(identity); err != nil {
		t.Fatal(err)
	}
	if err := manager.releaseAgentEnvironment(context.Background(), identity); err == nil {
		t.Fatal("broker reported successful cleanup without deleting the worker-owned root")
	}
	if _, err := os.Stat(root); err != nil {
		t.Fatalf("worker root was forgotten despite incomplete deletion: %v", err)
	}
	if _, err := ensureAgentEnvironmentRoot(identity); !errors.Is(err, ErrAgentResourcesClosed) {
		t.Fatalf("fenced worker recreated an environment root: %v", err)
	}
	fixture.remove = true
	if err := manager.releaseAgentEnvironment(context.Background(), identity); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(root); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("broker cleanup left native private state: %v", err)
	}
	if fixture.calls != 2 {
		t.Fatalf("broker cleanup was not retried after failure: %d", fixture.calls)
	}
}

func TestNativeAgentRootCleanupDoesNotFallbackToOperatorRemoval(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, _, _ := newShellTestManager(t)
	identity := AgentIdentity{ID: "agent_abcdef9876543210", Generation: 1}
	root, err := ensureAgentEnvironmentRoot(identity)
	if err != nil {
		t.Fatal(err)
	}
	quarantine := filepath.Join(t.TempDir(), "unreleased-fixture")
	t.Cleanup(func() {
		if err := os.Rename(root, quarantine); err != nil {
			t.Errorf("quarantine mock worker-owned state: %v", err)
			return
		}
		if err := ConfirmReleasedNativeAgentRoot(identity, root); err != nil {
			t.Errorf("clear quarantined fixture registration: %v", err)
		}
	})
	launcher := &rejectingNativeAgentLauncher{}
	if err := manager.claimNativeAgentRoot(identity, "workspace-a", root, launcher); err != nil {
		t.Fatal(err)
	}
	if err := manager.fenceAgentResources(identity); err != nil {
		t.Fatal(err)
	}
	if err := manager.releaseAgentEnvironment(context.Background(), identity); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("native state was silently deleted without a broker releaser: %v", err)
	}
	if _, err := os.Stat(root); err != nil {
		t.Fatalf("native state disappeared without broker release: %v", err)
	}
}

func TestNativeAgentRootLeaseRejectsCrossWorkspaceReuse(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, _, _ := newShellTestManager(t)
	identity := AgentIdentity{ID: "agent_00aabbccdd223344", Generation: 1}
	root, err := ensureAgentEnvironmentRoot(identity)
	if err != nil {
		t.Fatal(err)
	}
	fixture := &nativeWorkerRootFixture{remove: true, releasedTo: filepath.Join(t.TempDir(), "broker-released")}
	if err := manager.claimNativeAgentRoot(identity, "workspace-one", root, fixture); err != nil {
		t.Fatal(err)
	}
	if err := manager.claimNativeAgentRoot(identity, "workspace-two", root, fixture); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("worker private root was reused across independent workspace grants: %v", err)
	}
	if err := manager.fenceAgentResources(identity); err != nil {
		t.Fatal(err)
	}
	if err := manager.releaseAgentEnvironment(context.Background(), identity); err != nil {
		t.Fatal(err)
	}
}

func TestNativeWorkerRootReleaseRequiresFenceAndNoOutstandingUse(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, _, _ := newShellTestManager(t)
	identity := AgentIdentity{ID: "agent_96aabbccddee0123", Generation: 1}
	root, err := ensureAgentEnvironmentRoot(identity)
	if err != nil {
		t.Fatal(err)
	}
	fixture := &nativeWorkerRootFixture{remove: true, releasedTo: filepath.Join(t.TempDir(), "broker-released")}
	if err := manager.claimNativeAgentRoot(identity, "workspace-a", root, fixture); err != nil {
		t.Fatal(err)
	}
	finish, err := manager.beginNativeWorkerUse(identity)
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.releaseAgentEnvironment(context.Background(), identity); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("unfenced native root was released: %v", err)
	}
	if err := manager.fenceAgentResources(identity); err != nil {
		t.Fatal(err)
	}
	if err := manager.releaseAgentEnvironment(context.Background(), identity); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("worker-owned HOME released during live process: %v", err)
	}
	if fixture.calls != 0 {
		t.Fatalf("protected broker was called during active work: %d", fixture.calls)
	}
	if _, err := os.Stat(root); err != nil {
		t.Fatalf("private state disappeared while in use: %v", err)
	}
	finish()
	if err := manager.releaseAgentEnvironment(context.Background(), identity); err != nil {
		t.Fatal(err)
	}
	if fixture.calls != 1 {
		t.Fatalf("broker did not own final release: %d", fixture.calls)
	}
}

func TestNativeWorkerUnsafeTerminationRetainsBrokerRoot(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, _, _ := newShellTestManager(t)
	identity := AgentIdentity{ID: "agent_44aabbccddee0123", Generation: 1}
	root, err := ensureAgentEnvironmentRoot(identity)
	if err != nil {
		t.Fatal(err)
	}
	quarantine := filepath.Join(t.TempDir(), "unreleased-fixture")
	t.Cleanup(func() {
		if err := os.Rename(root, quarantine); err != nil {
			t.Errorf("quarantine unsafe mock native root: %v", err)
			return
		}
		if err := ConfirmReleasedNativeAgentRoot(identity, root); err != nil {
			t.Errorf("clear quarantined fixture root: %v", err)
		}
	})
	fixture := &nativeWorkerRootFixture{remove: true, releasedTo: filepath.Join(t.TempDir(), "broker-released")}
	if err := manager.claimNativeAgentRoot(identity, "workspace-a", root, fixture); err != nil {
		t.Fatal(err)
	}
	if err := manager.fenceAgentResources(identity); err != nil {
		t.Fatal(err)
	}
	manager.markNativeWorkerUnsafe(identity)
	if err := manager.releaseAgentEnvironment(context.Background(), identity); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("unverified termination released native root: %v", err)
	}
	if fixture.calls != 0 {
		t.Fatalf("broker cleanup was invoked after unsafe termination: %d", fixture.calls)
	}
}

func TestNativeWorkerRootDoesNotReopenDuringPendingBrokerRelease(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, _, _ := newShellTestManager(t)
	identity := AgentIdentity{ID: "agent_11ff22ee33dd44cc", Generation: 1}
	root, err := ensureAgentEnvironmentRoot(identity)
	if err != nil {
		t.Fatal(err)
	}
	entered := make(chan struct{})
	gate := make(chan struct{})
	fixture := &nativeWorkerRootFixture{
		remove:         true,
		releasedTo:     filepath.Join(t.TempDir(), "broker-released"),
		releaseEntered: entered,
		releaseGate:    gate,
	}
	if err := manager.claimNativeAgentRoot(identity, "workspace-a", root, fixture); err != nil {
		t.Fatal(err)
	}
	if err := manager.fenceAgentResources(identity); err != nil {
		t.Fatal(err)
	}
	released := make(chan error, 1)
	go func() {
		released <- manager.releaseAgentEnvironment(context.Background(), identity)
	}()
	<-entered
	if _, err := ensureAgentEnvironmentRoot(identity); !errors.Is(err, ErrAgentResourcesClosed) {
		close(gate)
		<-released
		t.Fatalf("pending broker release reopened fenced agent HOME: %v", err)
	}
	if _, err := os.Stat(root); err != nil {
		close(gate)
		<-released
		t.Fatalf("worker root disappeared before broker release: %v", err)
	}
	close(gate)
	if err := <-released; err != nil {
		t.Fatal(err)
	}
	if _, err := ensureAgentEnvironmentRoot(identity); !errors.Is(err, ErrAgentResourcesClosed) {
		t.Fatalf("agent HOME recreated after broker release: %v", err)
	}
	if _, err := os.Stat(root); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("broker release left native root or replaced it: %v", err)
	}
}
