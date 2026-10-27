//go:build linux

package worker

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker"
	"go.mewis.me/codemcp/internal/testutil"
)

func rootAllocatorFixture(t *testing.T) (*LinuxRootAllocator, Request, string) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if os.Getuid() <= 0 || os.Getgid() <= 0 {
		t.Skip("requires non-root controller; never provisions host principals")
	}
	base, err := testutil.MkdirTemp("controller-root-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := testutil.RemoveAll(base); err != nil {
			t.Error(err)
		}
	})
	stage := filepath.Join(base, "staging")
	if err := os.Mkdir(stage, 0755); err != nil {
		t.Fatal(err)
	}
	endpoint := credentialbroker.Config{SocketPath: "/run/codemcp/broker/socket", ControllerUID: os.Getuid(), BrokerUID: os.Getuid() + 10, SocketGID: os.Getgid() + 10}
	// Filesystem fixtures use the current UID; controller deployment policy has separate tests.
	controller, _ := controllerFixture()
	controller.config, controller.group, controller.keyPath = endpoint, uint32(os.Getgid()), filepath.Join(base, "keys", "signing.key")
	controller.readKey = func(string, int) ([]byte, error) {
		t.Error("root reservation accessed signing key")
		return nil, ErrGrant
	}
	controller.invoke = func(context.Context, credentialbroker.Config, Operation, Request, ...SignedWorkerGrant) error {
		t.Error("root reservation invoked broker")
		return ErrGrant
	}
	cfg := Config{ControllerUID: uint32(os.Getuid()), ControllerGID: uint32(os.Getgid()), BrokerUID: uint32(endpoint.BrokerUID), BrokerGID: uint32(os.Getgid() + 10),
		StagingParent: stage, LeaseDir: filepath.Join(base, "leases"), OperatorConfigRoots: []string{filepath.Join(base, "operator")}}
	allocator, err := NewLinuxRootAllocator(controller, cfg)
	if err != nil {
		t.Fatal(err)
	}
	req := Request{WorkspaceID: "ws_test", AttemptID: "attempt_test", WorkspaceRoot: filepath.Join(base, "workspace"), WorkerUID: uint32(os.Getuid() + 20), WorkerGID: uint32(os.Getgid() + 20)}
	return allocator, req, base
}

func TestLinuxControllerRootReservationCreatesEmptyPinnedPrivateRoot(t *testing.T) {
	a, req, _ := rootAllocatorFixture(t)
	if err := os.Chmod(a.config.StagingParent, os.ModeSetgid|0755); err != nil {
		t.Fatal(err)
	}
	r, err := a.Reserve(t.Context(), req)
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Dir(r.Root()) != a.config.StagingParent || r.Root() == req.Root || r.lease.Request.Root != r.Root() {
		t.Fatal("root not bound to configured staging")
	}
	info, err := os.Stat(r.Root())
	if err != nil || info.Mode().Perm() != 0700 || info.Mode()&(os.ModeSetgid|os.ModeSetuid|os.ModeSticky) != 0 {
		t.Fatalf("private root unavailable: %v", err)
	}
	names, err := os.ReadDir(r.Root())
	if err != nil || len(names) != 0 {
		t.Fatalf("root populated before broker handoff: %v", err)
	}
	if r.lease.File.Device == 0 || r.lease.File.Inode == 0 || r.lease.Request.AttemptID != req.AttemptID || r.lease.Request.WorkspaceRoot != req.WorkspaceRoot {
		t.Fatal("reservation lost inode or operation scope")
	}
	if err := r.Validate(t.Context()); err != nil {
		t.Fatal(err)
	}
	if discarded, err := r.Discard(t.Context()); !discarded || err != nil {
		t.Fatalf("empty unpublished root not discarded: %v", err)
	}
	if _, err := os.Lstat(r.Root()); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("discard retained root")
	}
	if discarded, err := r.Discard(t.Context()); !discarded || err != nil {
		t.Fatal("discard is not idempotent")
	}
	if err := r.Handoff(t.Context()); err == nil {
		t.Fatal("discarded root handed to broker")
	}
}

func TestLinuxRootLaunchLeaseRequiresHandoffAndCurrentController(t *testing.T) {
	a, req, _ := rootAllocatorFixture(t)
	r, err := a.Reserve(t.Context(), req)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.LaunchLease(t.Context()); !errors.Is(err, ErrLease) {
		t.Fatalf("unpublished reservation yielded a launch lease: %v", err)
	}
	if err := r.Handoff(t.Context()); err != nil {
		t.Fatal(err)
	}
	lease, err := r.LaunchLease(t.Context())
	if err != nil || lease != r.lease {
		t.Fatalf("launch lost the exact reserved inode and scope: %+v %v", lease, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := r.LaunchLease(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled controller obtained a lease: %v", err)
	}
	a.controller.verifyIdentity = func(int, uint32, int) error { return ErrIdentity }
	if _, err := r.LaunchLease(t.Context()); !errors.Is(err, ErrIdentity) {
		t.Fatalf("changed controller obtained a lease: %v", err)
	}
}

func TestLinuxControllerRootHandoffPreventsLocalDiscard(t *testing.T) {
	a, req, _ := rootAllocatorFixture(t)
	r, err := a.Reserve(t.Context(), req)
	if err != nil {
		t.Fatal(err)
	}
	if err := r.Handoff(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := r.Handoff(t.Context()); err != nil {
		t.Fatal(err)
	}
	if discarded, err := r.Discard(t.Context()); discarded || err != nil {
		t.Fatalf("broker handoff allowed local discard: %v", err)
	}
	if _, err := os.Stat(r.Root()); err != nil {
		t.Fatal("handed-off root disappeared")
	}
}

func TestLinuxControllerRootReservationRejectsReplacementAndPopulatedDirectory(t *testing.T) {
	for _, kind := range []string{"root", "parent", "populated", "symlink"} {
		t.Run(kind, func(t *testing.T) {
			a, req, base := rootAllocatorFixture(t)
			r, err := a.Reserve(t.Context(), req)
			if err != nil {
				t.Fatal(err)
			}
			switch kind {
			case "root":
				if err := os.Rename(r.Root(), filepath.Join(base, "original-root")); err != nil {
					t.Fatal(err)
				}
				if err := os.Mkdir(r.Root(), 0700); err != nil {
					t.Fatal(err)
				}
			case "parent":
				if err := os.Rename(a.config.StagingParent, filepath.Join(base, "original-stage")); err != nil {
					t.Fatal(err)
				}
				if err := os.Mkdir(a.config.StagingParent, 0755); err != nil {
					t.Fatal(err)
				}
				if err := os.Mkdir(r.Root(), 0700); err != nil {
					t.Fatal(err)
				}
			case "populated":
				if err := os.WriteFile(filepath.Join(r.Root(), "retain"), []byte("fixture"), 0600); err != nil {
					t.Fatal(err)
				}
			case "symlink":
				if err := os.Rename(r.Root(), filepath.Join(base, "original-root")); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(filepath.Join(base, "original-root"), r.Root()); err != nil {
					t.Fatal(err)
				}
			}
			if err := r.Validate(t.Context()); err == nil {
				t.Fatal("changed root validated")
			}
			if err := r.Handoff(t.Context()); err == nil {
				t.Fatal("changed root handed off")
			}
			if discarded, err := r.Discard(t.Context()); discarded || err == nil {
				t.Fatal("changed or populated root discarded")
			}
			if _, err := os.Lstat(r.Root()); err != nil {
				t.Fatal("unowned replacement or retained data removed")
			}
		})
	}
}

func TestLinuxRootReservationRejectsInvalidScopeBeforeCreation(t *testing.T) {
	a, req, _ := rootAllocatorFixture(t)
	for _, edit := range []func(*Request){
		func(r *Request) { r.Root = filepath.Join(a.config.StagingParent, "existing") },
		func(r *Request) { r.WorkspaceRoot = a.config.StagingParent },
		func(r *Request) { r.WorkspaceID = "" },
		func(r *Request) { r.WorkerUID = a.config.BrokerUID },
		func(r *Request) { r.WorkerGID = a.config.ControllerGID },
	} {
		bad := req
		edit(&bad)
		if r, err := a.Reserve(t.Context(), bad); r != nil || err == nil {
			t.Fatal("invalid scope reserved a root")
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	for _, ctx := range []context.Context{nil, ctx} {
		if r, err := a.Reserve(ctx, req); r != nil || err == nil {
			t.Fatal("invalid context reserved a root")
		}
	}
	entries, err := os.ReadDir(a.config.StagingParent)
	if err != nil || len(entries) != 0 {
		t.Fatal("rejected reservation changed staging")
	}
	bad := a.config
	bad.ControllerUID++
	if _, err := NewLinuxRootAllocator(a.controller, bad); !errors.Is(err, ErrIdentity) {
		t.Fatalf("foreign controller allocator accepted: %v", err)
	}
	bad = a.config
	bad.StagingParent = filepath.Dir(a.controller.keyPath)
	if _, err := NewLinuxRootAllocator(a.controller, bad); err == nil {
		t.Fatal("staging overlaps signing key")
	}
}

func TestLinuxRootReservationsAreIndependentAndHandoffDiscardSerialize(t *testing.T) {
	a, req, _ := rootAllocatorFixture(t)
	var group sync.WaitGroup
	var mu sync.Mutex
	var reservations []*LinuxRootReservation
	for range 12 {
		group.Go(func() {
			r, err := a.Reserve(t.Context(), req)
			if err != nil {
				t.Errorf("reserve: %v", err)
				return
			}
			mu.Lock()
			reservations = append(reservations, r)
			mu.Unlock()
		})
	}
	group.Wait()
	seen := map[string]bool{}
	for _, r := range reservations {
		if seen[r.Root()] {
			t.Fatal("concurrent reservations share root")
		}
		seen[r.Root()] = true
		var handed, discarded bool
		group.Go(func() { handed = r.Handoff(t.Context()) == nil })
		group.Go(func() {
			var err error
			discarded, err = r.Discard(t.Context())
			if err != nil {
				t.Error(err)
			}
		})
		group.Wait()
		if handed == discarded {
			t.Fatal("root both handed off and discarded, or neither")
		}
	}
	if len(seen) != 12 {
		t.Fatalf("reserved %d independent roots", len(seen))
	}
}

func TestLinuxRootReservationsRecheckControllerBeforeHandoffOrDiscard(t *testing.T) {
	a, req, _ := rootAllocatorFixture(t)
	r, err := a.Reserve(t.Context(), req)
	if err != nil {
		t.Fatal(err)
	}
	a.controller.verifyIdentity = func(int, uint32, int) error { return ErrIdentity }
	if err := r.Handoff(t.Context()); !errors.Is(err, ErrIdentity) {
		t.Fatalf("changed controller handed off root: %v", err)
	}
	if discarded, err := r.Discard(t.Context()); discarded || !errors.Is(err, ErrIdentity) {
		t.Fatalf("changed controller removed root: %v", err)
	}
	if r, err := a.Reserve(t.Context(), req); r != nil || !errors.Is(err, ErrIdentity) {
		t.Fatalf("changed controller created root: %v", err)
	}
	a.controller.verifyIdentity = func(int, uint32, int) error { return nil }
	if discarded, err := r.Discard(t.Context()); !discarded || err != nil {
		t.Fatal(err)
	}
}
