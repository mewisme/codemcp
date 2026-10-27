package main

import (
	"context"
	"errors"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker/windowsipc"
)

func TestHelperRejectsPolicyOverridesAndMixedModes(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, args := range [][]string{
		nil, {"--service-policy=" + windowsipc.ServicePolicyPath},
		{"--service-policy=" + windowsipc.WorkerHelperPolicyPath, "--inspect"},
		{"--service-policy=" + windowsipc.WorkerHelperPolicyPath, "--serve"},
		{"--service-policy=" + windowsipc.WorkerHelperPolicyPath, "--diagnose"},
		{"--service-policy=" + windowsipc.WorkerHelperPolicyPath, "--policy=/etc/codemcp/worker-helper.json"},
		{"--service-policy=" + windowsipc.WorkerHelperPolicyPath, "--service-policy=" + windowsipc.WorkerHelperPolicyPath},
		{"--service-policy=" + windowsipc.WorkerHelperPolicyPath, "extra"},
		{"--key-file=untrusted.key"},
	} {
		if err := run(t.Context(), args); err == nil {
			t.Fatalf("unsafe startup accepted: %v: %v", args, err)
		}
	}
	for _, args := range [][]string{
		{"--service-policy="},
		{"--service-policy=", "--diagnose"},
		{"--service-policy=", "--policy=/etc/codemcp/worker-helper.json", "--serve"},
	} {
		if err := run(t.Context(), args); !errors.Is(err, errInvalidInvocation) {
			t.Fatalf("empty Windows service mode fell through to another helper mode: %v", err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if !errors.Is(run(ctx, []string{"--service-policy=" + windowsipc.WorkerHelperPolicyPath}), errInvalidInvocation) ||
		!errors.Is(run(nil, nil), errInvalidInvocation) {
		t.Fatal("invalid startup context accepted")
	}
}
