package main

import (
	"bytes"
	"context"
	"errors"
	"testing"
)

func TestWindowsBrokerRejectsIncompleteOrAmbiguousMode(t *testing.T) {
	for _, args := range [][]string{
		nil, {"--serve"}, {"--inspect"}, {"--serve", "--inspect"}, {"--key-file=secret", "extra"},
		{"--inspect", "--key-file=ignored", "--operation=grant"},
	} {
		var output bytes.Buffer
		if err := run(context.Background(), args, &output); !errors.Is(err, errInvalidInvocation) || output.Len() != 0 {
			t.Fatalf("invalid CLI request accepted: %v", err)
		}
	}
}

func TestWindowsBrokerDoesNotAcceptSecretsAsFlags(t *testing.T) {
	args := []string{"--inspect", "--service-name=broker", `--pipe-name=\\.\pipe\broker`, "--broker-sid=S-1-5-21-1-2-3-1001", "--controller-sid=S-1-5-21-1-2-3-1002", "--worker-sid=S-1-5-21-1-2-3-1003", "--scope-domain=workspace", "--scope-account=tenant", "--scope-name=inspect", "--key-file=C:\\broker\\auth.key", "--hmac-key=private"}
	if err := run(context.Background(), args, &bytes.Buffer{}); !errors.Is(err, errInvalidInvocation) {
		t.Fatalf("secret-bearing command-line flag accepted: %v", err)
	}
}

func TestWindowsBrokerRejectsUnpinnedServiceBeforeLoadingKey(t *testing.T) {
	args := []string{"--inspect", "--service-name=broker", `--pipe-name=\\.\pipe\broker`, "--broker-sid=S-1-5-21-1-2-3-1001", "--broker-image-sha256=INVALID", "--controller-sid=S-1-5-21-1-2-3-1002", "--worker-sid=S-1-5-21-1-2-3-1003", "--scope-domain=workspace", "--scope-account=tenant", "--scope-name=inspect", "--key-file=C:\\missing\\auth.key"}
	if err := run(context.Background(), args, &bytes.Buffer{}); !errors.Is(err, errInvalidInvocation) {
		t.Fatalf("malformed service pin reached key loading: %v", err)
	}
}
