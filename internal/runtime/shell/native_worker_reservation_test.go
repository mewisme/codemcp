package shell

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
)

type reservationFixture struct {
	mu        sync.Mutex
	root      string
	info      os.FileInfo
	handed    bool
	discarded bool
	discards  int
}

func (r *reservationFixture) Root() string { return r.root }
func (r *reservationFixture) check(ctx context.Context) error {
	if ctx == nil {
		return ErrNativeAgentLauncherUnavailable
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	info, err := os.Lstat(r.root)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || !os.SameFile(info, r.info) {
		return ErrNativeAgentLauncherUnavailable
	}
	entries, err := os.ReadDir(r.root)
	if err != nil || len(entries) != 0 {
		return ErrNativeAgentLauncherUnavailable
	}
	return nil
}
func (r *reservationFixture) Validate(ctx context.Context) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.handed || r.discarded {
		return ErrNativeAgentLauncherUnavailable
	}
	return r.check(ctx)
}
func (r *reservationFixture) Handoff(ctx context.Context) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.discarded {
		return ErrNativeAgentLauncherUnavailable
	}
	if r.handed {
		return nil
	}
	if err := r.check(ctx); err != nil {
		return err
	}
	r.handed = true
	return nil
}
func (r *reservationFixture) Discard(ctx context.Context) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.handed {
		return false, nil
	}
	if r.discarded {
		return true, nil
	}
	if err := r.check(ctx); err != nil {
		return false, err
	}
	if err := os.Remove(r.root); err != nil {
		return false, err
	}
	r.discarded = true
	r.discards++
	return true, nil
}

type reservingNativeLauncherFixture struct {
	rejectingNativeAgentLauncher
	stage        string
	quarantine   string
	reservation  *reservationFixture
	scope        NativeWorkerRootScope
	reserves     int
	prepares     int
	releases     int
	handoff      bool
	preflight    error
	cancel       context.CancelFunc
	reserveError error
}

func (f *reservingNativeLauncherFixture) CheckNativeAdmission(ctx context.Context) error {
	if f.preflight != nil {
		return f.preflight
	}
	return ctx.Err()
}
func (f *reservingNativeLauncherFixture) ReserveNativeWorkerRoot(ctx context.Context, scope NativeWorkerRootScope) (NativeWorkerRootReservation, error) {
	identity, ok := AgentIdentityFromContext(ctx)
	if !ok || identity != scope.Identity || scope.Root != "" {
		return nil, ErrNativeAgentLauncherUnavailable
	}
	f.reserves++
	root, err := os.MkdirTemp(f.stage, "worker-")
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(root, 0700); err != nil {
		return nil, err
	}
	info, err := os.Lstat(root)
	if err != nil {
		return nil, err
	}
	f.reservation = &reservationFixture{root: root, info: info}
	f.scope = scope
	if f.cancel != nil {
		f.cancel()
	}
	return f.reservation, f.reserveError
}
func (f *reservingNativeLauncherFixture) PrepareForeground(ctx context.Context, request AgentProcessRequest, _ *exec.Cmd) (AgentProcessIsolation, error) {
	f.prepares++
	if request.AgentRoot != f.reservation.Root() {
		return nil, errors.New("environment ignored reserved root")
	}
	if err := f.reservation.Validate(ctx); err != nil {
		return nil, err
	}
	if f.handoff {
		if err := handoffNativeEnvironmentRoot(ctx, request); err != nil {
			return nil, err
		}
		if err := os.Mkdir(filepath.Join(request.AgentRoot, "home"), 0700); err != nil {
			return nil, err
		}
	}
	return nil, ErrNativeAgentLauncherUnavailable
}
func (f *reservingNativeLauncherFixture) PrepareBackground(ctx context.Context, request AgentProcessRequest, cmd *exec.Cmd) (AgentProcessIsolation, error) {
	return f.PrepareForeground(ctx, request, cmd)
}
func (f *reservingNativeLauncherFixture) ReleaseNativeWorkerRootScope(ctx context.Context, scope NativeWorkerRootScope) error {
	identity, ok := AgentIdentityFromContext(ctx)
	if !ok || identity != scope.Identity || scope.Root != f.reservation.Root() {
		return ErrNativeAgentLauncherUnavailable
	}
	f.releases++
	return os.Rename(scope.Root, f.quarantine)
}

func TestNativeEnvironmentUsesEmptyReservationAndSeparatesPreHandoffCleanup(t *testing.T) {
	for _, background := range []bool{false, true} {
		for _, handoff := range []bool{false, true} {
			t.Run(fmt.Sprintf("background=%v/handoff=%v", background, handoff), func(t *testing.T) {
				t.Setenv("CM_CONFIG_DIR", t.TempDir())
				manager, workspaceID, _ := newShellTestManager(t)
				generation := uint64(1)
				if background {
					generation += 2
				}
				if handoff {
					generation++
				}
				identity := AgentIdentity{ID: "agent_aa1234567890bbcc", Generation: generation}
				ctx := WithAgentIdentity(t.Context(), identity)
				cleanupRejectedNativeAgentFixture(t, ctx)
				fixture := &reservingNativeLauncherFixture{stage: t.TempDir(), quarantine: filepath.Join(t.TempDir(), "released"), handoff: handoff}
				if err := manager.SetNativeAgentLauncher(fixture); err != nil {
					t.Fatal(err)
				}
				var err error
				if background {
					processes := NewProcessManager(manager.workspaces, manager)
					_, err = processes.Start(ctx, workspaceID, "echo reserved")
				} else {
					_, err = manager.Exec(ctx, workspaceID, "echo reserved")
				}
				if !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
					t.Fatalf("fixture did not reject process launch: %v", err)
				}
				if fixture.reserves != 1 || fixture.prepares != 1 {
					t.Fatalf("reserves=%d prepares=%d", fixture.reserves, fixture.prepares)
				}
				if err := reserveNativeEnvironmentRoot(ctx, NativeWorkerRootScope{WorkspaceID: "other-workspace", WorkspaceRoot: t.TempDir(), Identity: identity}, fixture); err == nil {
					t.Fatal("reservation reused in another workspace")
				}
				changedLauncher := &reservingNativeLauncherFixture{stage: t.TempDir()}
				if err := reserveNativeEnvironmentRoot(ctx, fixture.scope, changedLauncher); err == nil || changedLauncher.reserves != 0 {
					t.Fatal("another launcher adopted an existing reservation")
				}
				for _, unapproved := range []context.Context{ctx, withNativeReservationEnvironment(ctx, changedLauncher)} {
					if _, err := shellEnvironmentForExecution(unapproved, nil); !errors.Is(err, ErrAgentEnvironmentUnavailable) {
						t.Fatal("generic or different-launcher environment adopted a native reservation")
					}
				}
				if err := manager.CleanupAgentResources(identity); err != nil {
					t.Fatal(err)
				}
				if handoff {
					if fixture.releases != 1 || fixture.reservation.discards != 0 {
						t.Fatal("handed-off root bypassed protected release")
					}
				} else if fixture.releases != 0 || fixture.reservation.discards != 1 {
					t.Fatal("unpublished root was not discarded locally")
				}
				if _, err := os.Lstat(fixture.reservation.Root()); !errors.Is(err, os.ErrNotExist) {
					t.Fatal("reservation retained after cleanup")
				}
			})
		}
	}
}

func TestNativeReservationPreflightAndCancellationDoNotLeakUnclaimedRoots(t *testing.T) {
	for _, mode := range []string{"denied", "canceled", "populated"} {
		t.Run(mode, func(t *testing.T) {
			t.Setenv("CM_CONFIG_DIR", t.TempDir())
			manager, workspaceID, _ := newShellTestManager(t)
			identity := AgentIdentity{ID: "agent_bb1234567890ccdd", Generation: uint64(len(mode))}
			ctx, cancel := context.WithCancel(WithAgentIdentity(t.Context(), identity))
			defer cancel()
			cleanupRejectedNativeAgentFixture(t, ctx)
			fixture := &reservingNativeLauncherFixture{stage: t.TempDir()}
			switch mode {
			case "denied":
				fixture.preflight = ErrProtectedBrokerNotReady
			case "canceled":
				fixture.cancel = cancel
			case "populated":
				if _, err := ensureAgentEnvironmentRoot(identity); err != nil {
					t.Fatal(err)
				}
			}
			if err := manager.SetNativeAgentLauncher(fixture); err != nil {
				t.Fatal(err)
			}
			if _, err := manager.Exec(ctx, workspaceID, "echo denied"); err == nil {
				t.Fatal("invalid reservation lifecycle admitted launch")
			}
			if fixture.prepares != 0 {
				t.Fatal("failed reservation reached worker preparation")
			}
			if mode == "canceled" && fixture.reserves != 1 {
				t.Fatal("cancellation fixture did not create a tracked reservation")
			}
			if mode != "canceled" && fixture.reserves != 0 {
				t.Fatal("denied or populated environment allocated another root")
			}
			if err := manager.CleanupAgentResources(identity); err != nil {
				t.Fatal(err)
			}
			entries, err := os.ReadDir(fixture.stage)
			if err != nil || len(entries) != 0 {
				t.Fatal("unclaimed reservation leaked")
			}
		})
	}
}

func TestNativeRejectedReservationCannotBeAdoptedByRetryAndKeepsCleanupCapability(t *testing.T) {
	for index, mode := range []string{"allocator_failure", "overlap"} {
		t.Run(mode, func(t *testing.T) {
			t.Setenv("CM_CONFIG_DIR", t.TempDir())
			manager, workspaceID, workspaceRoot := newShellTestManager(t)
			identity := AgentIdentity{ID: "agent_cc1234567890ddee", Generation: uint64(index + 1)}
			ctx := WithAgentIdentity(t.Context(), identity)
			cleanupRejectedNativeAgentFixture(t, ctx)
			fixture := &reservingNativeLauncherFixture{stage: t.TempDir()}
			if mode == "overlap" {
				fixture.stage = workspaceRoot
				if err := os.WriteFile(filepath.Join(workspaceRoot, "retain"), []byte("untouched"), 0600); err != nil {
					t.Fatal(err)
				}
			} else {
				fixture.reserveError = errors.New("allocation could not be finalized")
			}
			if err := manager.SetNativeAgentLauncher(fixture); err != nil {
				t.Fatal(err)
			}
			for range 2 {
				if _, err := manager.Exec(ctx, workspaceID, "echo rejected"); err == nil {
					t.Fatal("rejected root adopted on retry")
				}
			}
			if fixture.reserves != 1 || fixture.prepares != 0 {
				t.Fatal("rejected reservation reallocated or prepared")
			}
			if err := manager.CleanupAgentResources(identity); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Lstat(fixture.reservation.Root()); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("failed unpublished root leaked")
			}
			if mode == "overlap" {
				data, err := os.ReadFile(filepath.Join(workspaceRoot, "retain"))
				if err != nil || string(data) != "untouched" {
					t.Fatal("reservation cleanup deleted unrelated workspace data")
				}
			}
		})
	}
}
