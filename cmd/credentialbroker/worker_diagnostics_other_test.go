//go:build !windows

package main

import (
	"context"
	"errors"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func TestWindowsWorkerDiagnosticIsPlatformGated(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if err := run(context.Background(), []string{"--diagnose-worker-operations", "--inspection-acknowledged"}); !errors.Is(err, credentialbroker.ErrUnsupported) {
		t.Fatalf("Windows-only diagnostic ran on an unsupported platform: %v", err)
	}
}
