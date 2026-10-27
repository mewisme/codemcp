//go:build darwin

package main

import (
	"errors"
	"os"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func TestDarwinWorkerControllerRejectsWrongPrincipalBeforeKeyRead(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := credentialbroker.Config{SocketPath: "/private/run/codemcp/broker.sock", BrokerUID: os.Getuid() + 10, ControllerUID: os.Getuid() + 20, SocketGID: os.Getgid() + 30}
	opts := workerControllerOptions{Operation: "worker.verify", KeyPath: "/private/nonexistent/controller.key", ControllerGID: uint32(os.Getgid() + 20),
		WorkspaceID: "workspace", AttemptID: "attempt", WorkspaceRoot: "/Users/operator/project", Root: "/private/var/codemcp-workers/attempt", WorkerUID: uint32(os.Getuid() + 30), WorkerGID: uint32(os.Getgid() + 40)}
	if err := callTrustedWorkerOperation(t.Context(), cfg, opts); !errors.Is(err, errScopedServiceUntrusted) {
		t.Fatalf("wrong Darwin principal reached protected key: %v", err)
	}
}
