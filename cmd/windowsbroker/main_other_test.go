//go:build !windows

package main

import (
	"bytes"
	"context"
	"errors"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker/windowsipc"
)

func TestUnsupportedBrokerServiceOnLinux(t *testing.T) {
	args := []string{"--inspect", "--service-name=broker", `--pipe-name=\\.\pipe\broker`, "--broker-sid=S-1-5-21-1-2-3-1001", "--controller-sid=S-1-5-21-1-2-3-1002", "--worker-sid=S-1-5-21-1-2-3-1003", "--scope-domain=workspace", "--scope-account=tenant", "--scope-name=inspect", "--key-file=C:\\broker\\auth.key"}
	var out bytes.Buffer
	if err := run(context.Background(), args, &out); !errors.Is(err, windowsipc.ErrUnsupported) || out.Len() != 0 {
		t.Fatalf("non-Windows broker accepted an inspection: %v", err)
	}
}
