//go:build linux

package worker

import (
	"bytes"
	"context"
	"crypto/hmac"
	"encoding/hex"
	"errors"
	"sync"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func TestWorkerControllerSignsExactOperationScope(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := credentialbroker.Config{BrokerUID: 1001, ControllerUID: 1002, SocketGID: 1004}
	req := Request{
		WorkspaceID: "ws_test", AttemptID: "attempt_test",
		WorkspaceRoot: "/srv/code/workspace", Root: "/var/lib/codemcp/workers/attempt_test",
		WorkerUID: 1003, WorkerGID: 1003,
	}
	key := bytes.Repeat([]byte{0x72}, 32)
	for _, tc := range []struct {
		operation Operation
		expected  []Operation
	}{
		{OperationProvision, []Operation{OperationProvision, OperationVerify}},
		{OperationVerify, []Operation{OperationVerify}},
		{OperationRelease, []Operation{OperationRelease}},
	} {
		grants, err := SignOperationGrants(tc.operation, cfg, req, key)
		if err != nil || len(grants) != len(tc.expected) {
			t.Fatalf("signing %s failed: grants=%d err=%v", tc.operation, len(grants), err)
		}
		for i, grant := range grants {
			if grant.Scope.Operation != tc.expected[i] || grant.Scope.BrokerUID != 1001 ||
				grant.Scope.ControllerUID != 1002 || grant.Scope.WorkspaceID != req.WorkspaceID ||
				grant.Scope.AttemptID != req.AttemptID || grant.Scope.WorkspaceRoot != req.WorkspaceRoot ||
				grant.Scope.Root != req.Root || grant.Scope.WorkerUID != req.WorkerUID ||
				grant.Scope.WorkerGID != req.WorkerGID || grant.MAC == "" {
				t.Fatalf("grant %s is not bound to exact operation and request", grant.Scope.Operation)
			}
		}
		if len(grants) == 2 && grants[0].Nonce == grants[1].Nonce {
			t.Fatal("provision reused verify nonce")
		}
		if _, err := MarshalWorkerOperation(tc.operation, req, grants...); err != nil {
			t.Fatalf("worker IPC client rejected complete grants for %s: %v", tc.operation, err)
		}
		reqOther := req
		reqOther.AttemptID += "-different"
		if _, err := MarshalWorkerOperation(tc.operation, reqOther, grants...); !errors.Is(err, ErrGrant) {
			t.Fatalf("grants accepted modified request for %s: %v", tc.operation, err)
		}
	}
	for _, tc := range []struct {
		operation Operation
		request   Request
		key       []byte
	}{
		{Operation("inspect"), req, key},
		{OperationVerify, req, key[:31]},
		{OperationVerify, Request{WorkspaceID: "ws", AttemptID: "attempt"}, key},
	} {
		if _, err := SignOperationGrants(tc.operation, cfg, tc.request, tc.key); !errors.Is(err, ErrGrant) {
			t.Fatalf("invalid operation signing inputs accepted: %v", err)
		}
	}
}

func controllerFixture() (*LinuxController, Request) {
	cfg := credentialbroker.Config{SocketPath: "/run/codemcp/broker/service.sock", BrokerUID: 1001, ControllerUID: 1002, SocketGID: 1004}
	req := Request{WorkspaceID: "ws", AttemptID: "attempt", WorkspaceRoot: "/srv/workspace", Root: "/var/lib/codemcp/workers/attempt", WorkerUID: 1003, WorkerGID: 1003}
	c := &LinuxController{
		config: cfg, group: 1002, keyPath: "/var/lib/codemcp/controller/operation.key",
		verifyIdentity: func(int, uint32, int) error { return nil },
		readKey:        func(string, int) ([]byte, error) { return bytes.Repeat([]byte{0x52}, 32), nil },
		invoke: func(context.Context, credentialbroker.Config, Operation, Request, ...SignedWorkerGrant) error {
			return nil
		},
	}
	return c, req
}

func TestLinuxControllerSignsFreshGrantsAndClearsKeyAfterEveryCall(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	c, req := controllerFixture()
	key := bytes.Repeat([]byte{0x52}, 32)
	seen := map[string]bool{}
	reads, calls := 0, 0
	var lastRead []byte
	c.readKey = func(path string, uid int) ([]byte, error) {
		if path != c.keyPath || uid != c.config.ControllerUID {
			t.Fatal("key read changed owner or path")
		}
		reads++
		lastRead = append([]byte(nil), key...)
		return lastRead, nil
	}
	failure := errors.New("authenticated broker denied operation")
	c.invoke = func(ctx context.Context, cfg credentialbroker.Config, operation Operation, actual Request, grants ...SignedWorkerGrant) error {
		calls++
		if !bytes.Equal(lastRead, make([]byte, 32)) {
			t.Fatal("key bytes retained during broker IPC")
		}
		if cfg != c.config || actual != req || ctx == nil {
			t.Fatal("operation scope changed before IPC")
		}
		want := []Operation{operation}
		if operation == OperationProvision {
			want = []Operation{OperationProvision, OperationVerify}
		}
		if len(grants) != len(want) {
			t.Fatal("missing separate operation grants")
		}
		for i, g := range grants {
			scope := GrantScope{Operation: want[i], BrokerUID: 1001, ControllerUID: 1002, WorkspaceID: req.WorkspaceID, AttemptID: req.AttemptID, WorkspaceRoot: req.WorkspaceRoot, Root: req.Root, WorkerUID: req.WorkerUID, WorkerGID: req.WorkerGID}
			mac, err := hex.DecodeString(g.MAC)
			if err != nil || g.Scope != scope || !hmac.Equal(mac, workerGrantMAC(g, key)) || seen[g.Nonce] {
				t.Fatal("unsigned, reused or mismatched grant reached IPC")
			}
			seen[g.Nonce] = true
		}
		if operation == OperationRelease {
			return failure
		}
		return nil
	}
	for _, op := range []Operation{OperationProvision, OperationVerify, OperationVerify, OperationRelease} {
		err := c.Call(t.Context(), op, req)
		if op == OperationRelease {
			if !errors.Is(err, failure) {
				t.Fatal("IPC denial lost")
			}
		} else if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(lastRead, make([]byte, 32)) {
			t.Fatal("signing key retained after operation")
		}
	}
	if reads != 4 || calls != 4 {
		t.Fatalf("reads=%d calls=%d", reads, calls)
	}
}

func TestLinuxControllerRejectsInvalidScopeBeforeKeyOrIPC(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, tc := range []struct {
		name string
		edit func(*LinuxController, *Request)
	}{
		{"foreign_identity", func(c *LinuxController, _ *Request) {
			c.verifyIdentity = func(int, uint32, int) error { return ErrIdentity }
		}},
		{"controller_is_broker", func(c *LinuxController, _ *Request) { c.config.ControllerUID = c.config.BrokerUID }},
		{"worker_is_controller", func(_ *LinuxController, r *Request) { r.WorkerUID = 1002 }},
		{"worker_is_broker", func(_ *LinuxController, r *Request) { r.WorkerUID = 1001 }},
		{"worker_shares_controller_group", func(_ *LinuxController, r *Request) { r.WorkerGID = 1002 }},
		{"worker_shares_socket_group", func(_ *LinuxController, r *Request) { r.WorkerGID = 1004 }},
		{"reserved_uid", func(_ *LinuxController, r *Request) { r.WorkerUID = ^uint32(0) }},
		{"reserved_gid", func(_ *LinuxController, r *Request) { r.WorkerGID = ^uint32(0) }},
		{"missing_workspace", func(_ *LinuxController, r *Request) { r.WorkspaceID = "" }},
		{"missing_attempt", func(_ *LinuxController, r *Request) { r.AttemptID = "" }},
		{"relative_root", func(_ *LinuxController, r *Request) { r.Root = "relative" }},
		{"workspace_contains_root", func(_ *LinuxController, r *Request) { r.WorkspaceRoot = "/var/lib/codemcp" }},
		{"key_in_workspace", func(c *LinuxController, r *Request) { c.keyPath = r.WorkspaceRoot + "/key" }},
		{"key_in_worker_root", func(c *LinuxController, r *Request) { c.keyPath = r.Root + "/key" }},
		{"key_in_socket_directory", func(c *LinuxController, _ *Request) { c.keyPath = "/run/codemcp/broker/key" }},
		{"missing_key_reader", func(c *LinuxController, _ *Request) { c.readKey = nil }},
		{"missing_transport", func(c *LinuxController, _ *Request) { c.invoke = nil }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, req := controllerFixture()
			c.readKey = func(string, int) ([]byte, error) {
				t.Fatal("untrusted request reached key custody")
				return nil, ErrGrant
			}
			c.invoke = func(context.Context, credentialbroker.Config, Operation, Request, ...SignedWorkerGrant) error {
				t.Fatal("untrusted request reached IPC")
				return nil
			}
			tc.edit(c, &req)
			if err := c.Call(t.Context(), OperationVerify, req); err == nil {
				t.Fatal("untrusted request accepted")
			}
		})
	}
	c, req := controllerFixture()
	c.readKey = func(string, int) ([]byte, error) {
		t.Fatal("invalid context/operation reached signing key")
		return nil, ErrGrant
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	for _, ctx := range []context.Context{nil, ctx} {
		if err := c.Call(ctx, OperationVerify, req); err == nil {
			t.Fatal("invalid context accepted")
		}
	}
	if err := c.Call(t.Context(), Operation("unknown"), req); !errors.Is(err, ErrGrant) {
		t.Fatal(err)
	}
	var absent *LinuxController
	if err := absent.Call(t.Context(), OperationVerify, req); !errors.Is(err, ErrUnprovisioned) {
		t.Fatal(err)
	}
}

func TestLinuxControllerRechecksIdentityAfterKeyReadAndObservesRevocation(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	c, req := controllerFixture()
	calls, reads := 0, 0
	key := bytes.Repeat([]byte{0x52}, 32)
	c.invoke = func(context.Context, credentialbroker.Config, Operation, Request, ...SignedWorkerGrant) error {
		calls++
		return nil
	}
	c.readKey = func(string, int) ([]byte, error) {
		reads++
		if reads > 1 {
			return nil, credentialbroker.ErrOperationDenied
		}
		return key, nil
	}
	if err := c.Call(t.Context(), OperationVerify, req); err != nil {
		t.Fatal(err)
	}
	if err := c.Call(t.Context(), OperationVerify, req); !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("revoked signing key accepted: %v", err)
	}
	if calls != 1 || reads != 2 {
		t.Fatal("revocation was cached or ignored")
	}
	if !bytes.Equal(key, make([]byte, 32)) {
		t.Fatal("key was not cleared")
	}

	c, req = controllerFixture()
	key = bytes.Repeat([]byte{0x52}, 32)
	c.readKey = func(string, int) ([]byte, error) {
		c.verifyIdentity = func(int, uint32, int) error { return ErrIdentity }
		return key, nil
	}
	c.invoke = func(context.Context, credentialbroker.Config, Operation, Request, ...SignedWorkerGrant) error {
		t.Fatal("identity drift reached IPC")
		return nil
	}
	if err := c.Call(t.Context(), OperationVerify, req); !errors.Is(err, ErrIdentity) {
		t.Fatalf("identity drift accepted: %v", err)
	}
	if !bytes.Equal(key, make([]byte, 32)) {
		t.Fatal("key retained after identity drift")
	}
}

func TestLinuxControllerConcurrentCallsKeepSigningKeysAndNoncesIndependent(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	c, req := controllerFixture()
	var mu sync.Mutex
	var keys [][]byte
	seen := map[string]bool{}
	c.readKey = func(string, int) ([]byte, error) {
		key := bytes.Repeat([]byte{0x52}, 32)
		mu.Lock()
		keys = append(keys, key)
		mu.Unlock()
		return key, nil
	}
	c.invoke = func(_ context.Context, _ credentialbroker.Config, _ Operation, _ Request, grants ...SignedWorkerGrant) error {
		mu.Lock()
		defer mu.Unlock()
		for _, grant := range grants {
			mac, err := hex.DecodeString(grant.MAC)
			if err != nil || !hmac.Equal(mac, workerGrantMAC(grant, bytes.Repeat([]byte{0x52}, 32))) || seen[grant.Nonce] {
				return ErrGrant
			}
			seen[grant.Nonce] = true
		}
		return nil
	}
	var group sync.WaitGroup
	for range 16 {
		group.Go(func() {
			if err := c.Call(t.Context(), OperationProvision, req); err != nil {
				t.Errorf("concurrent controller call: %v", err)
			}
		})
	}
	group.Wait()
	if len(keys) != 16 || len(seen) != 32 {
		t.Fatalf("keys=%d grants=%d", len(keys), len(seen))
	}
	for _, key := range keys {
		if !bytes.Equal(key, make([]byte, 32)) {
			t.Fatal("concurrent request retained signing key")
		}
	}
}
