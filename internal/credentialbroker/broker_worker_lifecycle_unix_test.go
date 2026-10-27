//go:build linux || darwin

package credentialbroker

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestWorkerOperationDisconnectCancelsHandler(t *testing.T) {
	for _, extra := range []bool{false, true} {
		t.Run(map[bool]string{false: "disconnect", true: "extra frame"}[extra], func(t *testing.T) {
			t.Setenv("CM_CONFIG_DIR", t.TempDir())
			path := filepath.Join(t.TempDir(), "broker.sock")
			listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			started, stopped, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
			go func() {
				defer close(done)
				conn, err := listener.AcceptUnix()
				if err != nil {
					return
				}
				serveConnScoped(ctx, conn, os.Getuid(), &scopedBrokerPolicy{workerHandler: func(ctx context.Context, _ string, _ []byte) error {
					close(started)
					<-ctx.Done()
					close(stopped)
					return ctx.Err()
				}})
			}()
			conn, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: path, Net: "unix"})
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			if err := writeFrameLimit(conn, workerOperationRequest{Version: ProtocolVersion, Operation: "worker.verify", RequestID: strings.Repeat("a", 32), Payload: json.RawMessage(`{"fixture":true}`)}, MaxWorkerFrameBytes); err != nil {
				t.Fatal(err)
			}
			select {
			case <-started:
			case <-time.After(3 * time.Second):
				t.Fatal("authenticated worker handler did not start")
			}
			if extra {
				_, err = conn.Write([]byte{1})
				if err != nil {
					t.Fatal(err)
				}
			} else {
				conn.Close()
			}
			select {
			case <-stopped:
			case <-time.After(3 * time.Second):
				t.Fatal("abandoned operation kept its authorization context")
			}
			select {
			case <-done:
			case <-time.After(3 * time.Second):
				t.Fatal("worker connection did not drain")
			}
		})
	}
}
