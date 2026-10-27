//go:build windows

package windowsipc

import (
	"bytes"
	"context"
	"errors"
	"testing"
)

func TestWindowsWorkerServiceRejectsMissingOrSharedGrantAuthority(t *testing.T) {
	cfg := fixture()
	handler := func(context.Context, string, []byte) error { return nil }
	if server, err := NewWorkerServer(cfg, handler); server != nil || !errors.Is(err, ErrDenied) {
		t.Fatal("missing independent grant key accepted")
	}
	cfg.WorkerGrantKey = bytes.Clone(cfg.Key)
	if server, err := NewWorkerServer(cfg, handler); server != nil || !errors.Is(err, ErrDenied) {
		t.Fatal("reused transport HMAC key accepted as grant authority")
	}
	cfg.WorkerGrantKey = bytes.Repeat([]byte{0x73}, 32)
	if server, err := NewWorkerServer(cfg, nil); server != nil || !errors.Is(err, ErrDenied) {
		t.Fatal("worker server accepted no operation handler")
	}
}
