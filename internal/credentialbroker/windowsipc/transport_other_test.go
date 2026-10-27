//go:build !windows

package windowsipc

import (
	"context"
	"errors"
	"testing"
)

func TestUnsupportedOutsideWindows(t *testing.T) {
	cfg := fixture()
	server, err := NewServer(cfg)
	if server != nil || !errors.Is(err, ErrUnsupported) {
		t.Fatalf("non-Windows server supported: %v", err)
	}
	if err := server.Serve(context.Background()); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("non-Windows Serve supported: %v", err)
	}
	req, err := NewRequest(cfg, "scope.inspect")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Call(context.Background(), cfg, req); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("non-Windows Call supported: %v", err)
	}
	worker, err := NewWorkerRequest(cfg, WorkerVerifyOperation, []byte(`{"request":{}}`))
	if err != nil {
		t.Fatal(err)
	}
	if server, err := NewWorkerServer(cfg, func(context.Context, string, []byte) error { return nil }); server != nil || !errors.Is(err, ErrUnsupported) {
		t.Fatalf("non-Windows worker server supported: %v", err)
	}
	if _, err := CallWorker(context.Background(), cfg, worker); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("non-Windows worker call supported: %v", err)
	}
}
