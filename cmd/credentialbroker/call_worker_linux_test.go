//go:build linux

package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker"
	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

func TestWorkerControllerSignsExactOperationScope(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := credentialbroker.Config{BrokerUID: 1001, ControllerUID: 1002, SocketGID: 1004}
	req := worker.Request{
		WorkspaceID: "ws_test", AttemptID: "attempt_test",
		WorkspaceRoot: "/srv/code/workspace", Root: "/var/lib/codemcp/workers/attempt_test",
		WorkerUID: 1003, WorkerGID: 1003,
	}
	key := bytes.Repeat([]byte{0x72}, 32)
	for _, tc := range []struct {
		operation worker.Operation
		expected  []worker.Operation
	}{
		{worker.OperationProvision, []worker.Operation{worker.OperationProvision, worker.OperationVerify}},
		{worker.OperationVerify, []worker.Operation{worker.OperationVerify}},
		{worker.OperationRelease, []worker.Operation{worker.OperationRelease}},
	} {
		grants, err := signWorkerOperationGrants(tc.operation, cfg, req, key)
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
		if _, err := worker.MarshalWorkerOperation(tc.operation, req, grants...); err != nil {
			t.Fatalf("worker IPC client rejected complete grants for %s: %v", tc.operation, err)
		}
		reqOther := req
		reqOther.AttemptID += "-different"
		if _, err := worker.MarshalWorkerOperation(tc.operation, reqOther, grants...); !errors.Is(err, worker.ErrGrant) {
			t.Fatalf("grants accepted modified request for %s: %v", tc.operation, err)
		}
	}
	for _, tc := range []struct {
		operation worker.Operation
		request   worker.Request
		key       []byte
	}{
		{worker.Operation("worker.inspect"), req, key},
		{worker.OperationVerify, req, key[:31]},
		{worker.OperationVerify, worker.Request{WorkspaceID: "ws", AttemptID: "attempt"}, key},
	} {
		if _, err := signWorkerOperationGrants(tc.operation, cfg, tc.request, tc.key); !errors.Is(err, worker.ErrGrant) {
			t.Fatalf("invalid operation signing inputs accepted: %v", err)
		}
	}
}

func TestWorkerControllerInvocationRequiresProtectedPrincipalBeforeKeyAccess(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := credentialbroker.Config{
		SocketPath: "/run/codemcp/broker.sock", BrokerUID: os.Getuid() + 10,
		ControllerUID: os.Getuid() + 20, SocketGID: os.Getgid() + 30,
	}
	options := workerControllerOptions{
		Operation: string(worker.OperationVerify), KeyPath: "/invalid/nonexistent/controller.key",
		ControllerGID: uint32(os.Getgid() + 20),
		WorkspaceID:   "ws", AttemptID: "attempt", WorkspaceRoot: "/home/example/project",
		Root: "/var/lib/codemcp/worker-attempt", WorkerUID: uint32(os.Getuid() + 30),
		WorkerGID: uint32(os.Getgid() + 40),
	}
	for _, mutate := range []func(*credentialbroker.Config, *workerControllerOptions){
		func(c *credentialbroker.Config, o *workerControllerOptions) {},
		func(c *credentialbroker.Config, o *workerControllerOptions) { c.ControllerUID = c.BrokerUID },
		func(c *credentialbroker.Config, o *workerControllerOptions) { o.WorkerUID = uint32(c.BrokerUID) },
		func(c *credentialbroker.Config, o *workerControllerOptions) { o.KeyPath = o.WorkspaceRoot + "/key" },
		func(c *credentialbroker.Config, o *workerControllerOptions) {
			o.KeyPath = filepath.Dir(c.SocketPath) + "/key"
		},
	} {
		conf, opts := cfg, options
		mutate(&conf, &opts)
		if err := callTrustedWorkerOperation(t.Context(), conf, opts); !errors.Is(err, errScopedServiceUntrusted) {
			t.Fatalf("untrusted controller invocation passed authentication preflight: %v", err)
		}
	}
	if err := verifyWorkerControllerPrincipal(os.Getuid()+1, uint32(os.Getgid()), os.Getgid()+1); !errors.Is(err, errScopedServiceUntrusted) {
		t.Fatalf("controller identity mismatch accepted: %v", err)
	}
}

func TestWorkerControllerInvocationFlagsRejectModeMixing(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	base := []string{
		"--call-worker-operation", "--worker-operation", "worker.verify",
		"--worker-controller-key-file", "/var/lib/codemcp/controller/operation.key",
		"--worker-workspace-id", "ws", "--worker-attempt-id", "attempt",
		"--worker-workspace-root", "/home/example/project",
		"--worker-resource-root", "/var/lib/codemcp/workers/attempt",
		"--worker-uid", fmt.Sprint(os.Getuid() + 30), "--worker-gid", fmt.Sprint(os.Getgid() + 30),
		"--controller-gid", fmt.Sprint(os.Getgid() + 20),
		"--socket", "/run/codemcp/broker.sock", "--socket-gid", fmt.Sprint(os.Getgid() + 40),
		"--broker-uid", fmt.Sprint(os.Getuid() + 10), "--controller-uid", fmt.Sprint(os.Getuid() + 20),
	}
	for _, extra := range [][]string{
		{"--status"}, {"--serve-scoped-inspection"}, {"--inspect-scope"}, {"--diagnose"},
		{"--verify-storage"}, {"--inspect-provisioning"}, {"--preview-provisioning"},
		{"--serve-worker-operations"}, {"--worker-grant-key-file", "/var/lib/codemcp/broker.key"},
		{"--operator-config-root", "/home/example/config"}, {"--scope-auth-key-file", "/var/lib/codemcp/scope.key"},
		{"--provision-operation", "install"}, {"--key-file", "/var/lib/codemcp/storage.key"},
	} {
		err := run(t.Context(), append(append([]string{}, base...), extra...))
		if err == nil {
			t.Fatalf("mixed controller invocation accepted: %v", extra)
		}
	}
	for _, args := range [][]string{
		{"--worker-operation", "worker.verify"},
		{"--worker-controller-key-file", "/var/lib/codemcp/controller/operation.key"},
		{"--worker-workspace-id", "ws"},
		{"--worker-attempt-id", "attempt"},
		{"--worker-workspace-root", "/home/example/project"},
		{"--worker-resource-root", "/var/lib/codemcp/workers/attempt"},
	} {
		err := run(t.Context(), args)
		if err == nil || !strings.Contains(err.Error(), "require --call-worker-operation") {
			t.Fatalf("worker operation scope accepted without explicit invocation: %v: %v", args, err)
		}
	}
	for _, removeFlag := range []string{
		"--controller-gid", "--worker-uid", "--worker-gid",
	} {
		var args []string
		for i := 0; i < len(base); i++ {
			if base[i] == removeFlag {
				i++
				continue
			}
			args = append(args, base[i])
		}
		err := run(t.Context(), args)
		if err == nil || !strings.Contains(err.Error(), "worker operation requires only") {
			t.Fatalf("missing required %s accepted: %v", removeFlag, err)
		}
	}
	for _, removeFlag := range []string{
		"--worker-operation", "--worker-controller-key-file", "--worker-workspace-id",
		"--worker-attempt-id", "--worker-workspace-root", "--worker-resource-root",
		"--socket", "--broker-uid", "--controller-uid", "--socket-gid",
	} {
		var args []string
		for i := 0; i < len(base); i++ {
			if base[i] == removeFlag {
				i++
				continue
			}
			args = append(args, base[i])
		}
		err := run(t.Context(), args)
		if err == nil || !strings.Contains(err.Error(), "requires an explicit operation") {
			t.Fatalf("missing required %s accepted: %v", removeFlag, err)
		}
	}
	if err := run(t.Context(), base); !errors.Is(err, errScopedServiceUntrusted) {
		t.Fatalf("wrong controller UID did not fail closed before key access: %v", err)
	}
}

func TestWorkerControllerRejectsUntrustedKeyFixture(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if os.Getuid() <= 0 || os.Getgid() <= 0 {
		t.Skip("requires unprivileged controller principal")
	}
	root, keyPath := scopedKeyFixture(t)
	cfg := credentialbroker.Config{
		SocketPath: "/run/codemcp/broker.sock", BrokerUID: os.Getuid() + 1,
		ControllerUID: os.Getuid(), SocketGID: os.Getgid() + 1,
	}
	options := workerControllerOptions{
		Operation: string(worker.OperationVerify), KeyPath: keyPath, ControllerGID: uint32(os.Getgid()),
		WorkspaceID: "ws", AttemptID: "attempt", WorkspaceRoot: "/home/example/project",
		Root: "/var/lib/codemcp/workers/attempt", WorkerUID: uint32(os.Getuid() + 2),
		WorkerGID: uint32(os.Getgid() + 2),
	}
	if err := os.Chmod(keyPath, 0600); err != nil {
		t.Fatal(err)
	}
	if key, err := readProtectedScopeKey(keyPath, cfg.ControllerUID); err == nil {
		clear(key)
		t.Fatal("insecure controller signing key accepted")
	}
	if err := os.Chmod(keyPath, 0400); err != nil {
		t.Fatal(err)
	}
	options.KeyPath = filepath.Join(root, "symlink.key")
	if err := os.Symlink(keyPath, options.KeyPath); err != nil {
		t.Fatal(err)
	}
	if key, err := readProtectedScopeKey(options.KeyPath, cfg.ControllerUID); err == nil {
		clear(key)
		t.Fatal("controller signing key symlink accepted")
	}
	if err := verifyWorkerControllerPrincipal(cfg.ControllerUID+1, options.ControllerGID, cfg.SocketGID); !errors.Is(err, errScopedServiceUntrusted) {
		t.Fatal("foreign controller principal accepted")
	}
}
