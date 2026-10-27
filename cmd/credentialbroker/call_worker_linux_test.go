//go:build linux

package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker"
	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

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
	if _, err := worker.NewLinuxController(credentialbroker.Config{SocketPath: "/run/codemcp/broker.sock", BrokerUID: os.Getuid() + 2, ControllerUID: os.Getuid() + 1, SocketGID: os.Getgid() + 1}, uint32(os.Getgid()), "/var/lib/codemcp/controller/key"); !errors.Is(err, worker.ErrIdentity) {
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
	cfg.ControllerUID++
	if _, err := worker.NewLinuxController(cfg, options.ControllerGID, options.KeyPath); !errors.Is(err, worker.ErrIdentity) {
		t.Fatal("foreign controller principal accepted")
	}
}
