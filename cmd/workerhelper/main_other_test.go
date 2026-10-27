//go:build !windows

package main

import (
	"errors"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker/windowsipc"
)

func TestHelperCannotStartOutsideWindows(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if err := run(t.Context(), []string{"--service-policy=" + windowsipc.WorkerHelperPolicyPath}); !errors.Is(err, windowsipc.ErrUnsupported) {
		t.Fatalf("unsupported service accepted: %v", err)
	}
}
