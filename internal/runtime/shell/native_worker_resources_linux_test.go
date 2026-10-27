//go:build linux

package shell

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker"
	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

type nativeWorkerCall struct {
	operation worker.Operation
	request   worker.Request
}
type nativeWorkerClientFixture struct {
	calls   []nativeWorkerCall
	failure error
}

func (f *nativeWorkerClientFixture) Call(_ context.Context, operation worker.Operation, request worker.Request) error {
	f.calls = append(f.calls, nativeWorkerCall{operation, request})
	return f.failure
}
func nativeResourcesFixture(t *testing.T) (*linuxNativeWorkerResources, *nativeWorkerClientFixture, AgentProcessRequest, NativeWorkerPrincipal) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if os.Getuid() <= 0 || os.Getgid() <= 0 {
		t.Skip("requires unprivileged controller; does not provision host accounts")
	}
	client := &nativeWorkerClientFixture{}
	cfg := credentialbroker.Config{ControllerUID: os.Getuid(), BrokerUID: os.Getuid() + 10, SocketGID: os.Getgid() + 10}
	resources := &linuxNativeWorkerResources{config: cfg, controllerGID: uint32(os.Getgid()), client: client,
		owner: func(string) (uint32, uint32, error) { return uint32(cfg.ControllerUID), uint32(os.Getgid()), nil }}
	req := AgentProcessRequest{WorkspaceID: "ws_test", WorkspaceRoot: filepath.Join(t.TempDir(), "workspace"), AgentRoot: filepath.Join(t.TempDir(), "worker"),
		Identity: AgentIdentity{ID: "agent_aabbccddeeff8765", Generation: 1}}
	principal := NativeWorkerPrincipal{UserID: uint32(os.Getuid() + 20), GroupID: uint32(os.Getgid() + 20)}
	return resources, client, req, principal
}

func TestNativeBrokerResourcesBindTrustedAttemptAcrossProvisionVerifyRelease(t *testing.T) {
	r, client, request, principal := nativeResourcesFixture(t)
	gate := NewNativeBrokerGate(r.config)
	gate.resources = r
	gate.probe = func(context.Context, credentialbroker.Config) (credentialbroker.Status, error) {
		return credentialbroker.Status{Version: credentialbroker.ProtocolVersion, State: "READY"}, nil
	}
	for _, identity := range []AgentIdentity{
		request.Identity,
		{ID: request.Identity.ID, Generation: 27},
		{Session: strings.Repeat("a", 64), Generation: 1},
	} {
		request.Identity = identity
		ctx := WithAgentIdentity(t.Context(), identity)
		scope := NativeWorkerRootScope{WorkspaceID: request.WorkspaceID, WorkspaceRoot: request.WorkspaceRoot, Root: request.AgentRoot, Identity: identity}
		r.owner = func(string) (uint32, uint32, error) { return uint32(r.config.ControllerUID), r.controllerGID, nil }
		if err := gate.ProvisionNativeWorkerRoot(ctx, request, principal); err != nil {
			t.Fatal(err)
		}
		r.owner = func(string) (uint32, uint32, error) { return principal.UserID, principal.GroupID, nil }
		if err := gate.ProvisionNativeWorkerRoot(ctx, request, principal); err != nil {
			t.Fatal(err)
		}
		if err := gate.VerifyNativeWorkerAccess(ctx, request, principal); err != nil {
			t.Fatal(err)
		}
		if err := gate.ReleaseNativeWorkerScope(ctx, scope, principal); err != nil {
			t.Fatal(err)
		}
		calls := client.calls[len(client.calls)-4:]
		for i, op := range []worker.Operation{worker.OperationProvision, worker.OperationVerify, worker.OperationVerify, worker.OperationRelease} {
			want := worker.Request{WorkspaceID: scope.WorkspaceID, AttemptID: identity.key(), WorkspaceRoot: scope.WorkspaceRoot, Root: scope.Root, WorkerUID: principal.UserID, WorkerGID: principal.GroupID}
			if calls[i].operation != op || calls[i].request != want {
				t.Fatalf("lost exact attempt/workspace/principal scope: %+v", calls[i])
			}
			if _, err := worker.SignOperationGrants(op, r.config, calls[i].request, bytes.Repeat([]byte{0x63}, 32)); err != nil {
				t.Fatalf("trusted runtime identity cannot cross the broker signing boundary: %v", err)
			}
		}
		if err := gate.Check(ctx); !errors.Is(err, ErrBrokerWorkerGrantUnavailable) {
			t.Fatalf("resource calls promoted readiness: %v", err)
		}
		if err := gate.AuthorizeNativeWorker(ctx, request, principal); !errors.Is(err, ErrProtectedBrokerNotReady) {
			t.Fatalf("resource success admitted a process: %v", err)
		}
		if err := gate.ReleaseNativeWorkerResources(ctx, identity, scope.Root, principal); !errors.Is(err, ErrProtectedBrokerNotReady) {
			t.Fatalf("legacy cleanup discarded workspace scope: %v", err)
		}
	}
}

func TestNativeBrokerResourcesRejectUntrustedScopeBeforeIPC(t *testing.T) {
	for _, tc := range []struct {
		name string
		edit func(*AgentProcessRequest, *NativeWorkerPrincipal)
	}{
		{"changed_generation", func(r *AgentProcessRequest, _ *NativeWorkerPrincipal) { r.Identity.Generation++ }},
		{"missing_identity", func(r *AgentProcessRequest, _ *NativeWorkerPrincipal) { r.Identity = AgentIdentity{} }},
		{"missing_workspace", func(r *AgentProcessRequest, _ *NativeWorkerPrincipal) { r.WorkspaceID = "" }},
		{"missing_workspace_root", func(r *AgentProcessRequest, _ *NativeWorkerPrincipal) { r.WorkspaceRoot = "" }},
		{"relative_worker_root", func(r *AgentProcessRequest, _ *NativeWorkerPrincipal) { r.AgentRoot = "relative" }},
		{"unclean_root", func(r *AgentProcessRequest, _ *NativeWorkerPrincipal) { r.AgentRoot += "/.." }},
		{"workspace_contains_worker", func(r *AgentProcessRequest, _ *NativeWorkerPrincipal) {
			r.AgentRoot = filepath.Join(r.WorkspaceRoot, "worker")
		}},
		{"worker_contains_workspace", func(r *AgentProcessRequest, _ *NativeWorkerPrincipal) {
			r.WorkspaceRoot = filepath.Join(r.AgentRoot, "workspace")
		}},
		{"worker_is_controller", func(_ *AgentProcessRequest, p *NativeWorkerPrincipal) { p.UserID = uint32(os.Getuid()) }},
		{"worker_shares_controller_group", func(_ *AgentProcessRequest, p *NativeWorkerPrincipal) { p.GroupID = uint32(os.Getgid()) }},
		{"reserved_worker", func(_ *AgentProcessRequest, p *NativeWorkerPrincipal) { p.UserID = ^uint32(0) }},
		{"nonunix_token", func(_ *AgentProcessRequest, p *NativeWorkerPrincipal) { p.Token = 1 }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r, client, request, principal := nativeResourcesFixture(t)
			ctx := WithAgentIdentity(t.Context(), request.Identity)
			tc.edit(&request, &principal)
			scope := NativeWorkerRootScope{WorkspaceID: request.WorkspaceID, WorkspaceRoot: request.WorkspaceRoot, Root: request.AgentRoot, Identity: request.Identity}
			for _, err := range []error{r.Provision(ctx, request, principal), r.Verify(ctx, request, principal), r.Release(ctx, scope, principal)} {
				if err == nil {
					t.Fatal("untrusted scope accepted")
				}
			}
			if len(client.calls) != 0 {
				t.Fatal("untrusted scope reached signing/IPC")
			}
		})
	}
	r, client, request, principal := nativeResourcesFixture(t)
	scope := NativeWorkerRootScope{WorkspaceID: request.WorkspaceID, WorkspaceRoot: request.WorkspaceRoot, Root: request.AgentRoot, Identity: request.Identity}
	canceled, cancel := context.WithCancel(WithAgentIdentity(t.Context(), request.Identity))
	cancel()
	for _, ctx := range []context.Context{nil, context.Background(), canceled} {
		for _, err := range []error{r.Provision(ctx, request, principal), r.Verify(ctx, request, principal), r.Release(ctx, scope, principal)} {
			if err == nil {
				t.Fatal("missing or canceled trusted context accepted")
			}
		}
	}
	if len(client.calls) != 0 {
		t.Fatal("invalid context reached IPC")
	}
}

func TestNativeBrokerResourcesRetainScopeAndRefuseUnknownRootOwnership(t *testing.T) {
	r, client, req, principal := nativeResourcesFixture(t)
	ctx := WithAgentIdentity(t.Context(), req.Identity)
	for _, owner := range []struct{ uid, gid uint32 }{
		{uint32(r.config.ControllerUID), r.controllerGID + 1},
		{principal.UserID, r.controllerGID},
		{uint32(r.config.BrokerUID), r.controllerGID},
	} {
		r.owner = func(string) (uint32, uint32, error) { return owner.uid, owner.gid, nil }
		if err := r.Provision(ctx, req, principal); err == nil {
			t.Fatal("unexpected root owner reached provisioning")
		}
	}
	if len(client.calls) != 0 {
		t.Fatal("unsafe ownership reached IPC")
	}
	failure := errors.New("broker denied operation")
	client.failure = failure
	r.owner = func(string) (uint32, uint32, error) { return uint32(r.config.ControllerUID), r.controllerGID, nil }
	if err := r.Provision(ctx, req, principal); !errors.Is(err, failure) {
		t.Fatalf("IPC failure lost: %v", err)
	}
	if client.calls[0].request.AttemptID != req.Identity.key() {
		t.Fatal("failure changed attempt binding")
	}
}

func TestNativeWorkerRootOwnerRejectsRedirectedOrNonprivateRoot(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	root := t.TempDir()
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	if _, _, err := nativeRootOwner(root); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(root, link); err != nil {
		t.Fatal(err)
	}
	if _, _, err := nativeRootOwner(link); err == nil {
		t.Fatal("redirected root accepted")
	}
	if err := os.Chmod(root, 0755); err != nil {
		t.Fatal(err)
	}
	if _, _, err := nativeRootOwner(root); err == nil {
		t.Fatal("nonprivate root accepted")
	}
}
