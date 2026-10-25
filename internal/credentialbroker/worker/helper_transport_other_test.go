//go:build !linux

package worker

import (
	"context"
	"errors"
	"testing"
)

func TestUnsupportedHelperTransport(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if _, err := NewLinuxHelperListener("/helper.sock", 1); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("listener: %v", err)
	}
	if err := VerifyViaLinuxHelper(context.Background(), "/helper.sock", 1, HelperProbeRequest{}); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("client: %v", err)
	}
	if err := new(LinuxHelperServer).ServeListener(context.Background(), nil, "/helper.sock"); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("server: %v", err)
	}
}
