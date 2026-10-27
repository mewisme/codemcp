//go:build windows

package main

import (
	"context"
	"errors"
	"testing"
)

func TestWindowsWorkerCLIRefusesUnprovisionedNativeOperations(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, args := range [][]string{
		{"--serve-worker-operations"},
		{"--call-worker-operation"},
		{"--call-worker-operation", "--worker-operation", "worker.provision"},
	} {
		if err := run(context.Background(), args); !errors.Is(err, errWindowsWorkerUnavailable) {
			t.Fatalf("Windows worker command crossed unimplemented authority boundary: %v: %v", args, err)
		}
	}
	for _, args := range [][]string{
		{"--diagnose-worker-operations"},
		{"--diagnose-worker-operations", "--inspection-acknowledged", "--serve-worker-operations"},
		{"--diagnose-worker-operations", "--inspection-acknowledged", "--call-worker-operation"},
		{"--diagnose-worker-operations", "--inspection-acknowledged", "--worker-controller-key-file", `C:\secrets\key`},
	} {
		if err := run(context.Background(), args); err == nil {
			t.Fatalf("Windows worker diagnostic accepted missing acknowledgment or mixed operation flags: %v", args)
		}
	}
}
