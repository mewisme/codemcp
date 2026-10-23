package main

import (
	"context"
	"testing"
)

func TestBrokerCommandRejectsImplicitOrSameIdentityProvisioning(t *testing.T) {
	for _, args := range [][]string{
		{},
		{"--socket", "relative.sock", "--broker-uid", "1001", "--controller-uid", "1002"},
		{"--socket", "/tmp/example.sock", "--broker-uid", "1001", "--controller-uid", "1001"},
		{"--socket", "/tmp/example.sock", "--broker-uid", "0", "--controller-uid", "1001"},
	} {
		if err := run(context.Background(), args); err == nil {
			t.Fatalf("broker accepted unsafe or implicit identity: %v", args)
		}
	}
	if err := run(context.Background(), []string{"--unexpected-flag"}); err == nil {
		t.Fatal("broker ignored unrecognized arguments")
	}
	if err := run(context.Background(), []string{"unexpected"}); err == nil {
		t.Fatal("broker accepted positional arguments")
	}
	if err := run(context.Background(), []string{"--verify-storage"}); err == nil {
		t.Fatal("broker verified storage without dedicated OS principals and file paths")
	}
	if err := run(context.Background(), []string{"--verify-storage", "--status"}); err == nil {
		t.Fatal("broker combined status lookup and privileged storage verification")
	}
	if err := run(context.Background(), []string{"--key-file", "/tmp/nonexistent"}); err == nil {
		t.Fatal("broker accepted a storage path on the readiness-only server")
	}
	if err := run(context.Background(), []string{"--verify-storage", "--socket", "/tmp/broker.sock"}); err == nil {
		t.Fatal("storage verification accepted an IPC endpoint flag")
	}
}
