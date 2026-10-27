//go:build linux

package main

import (
	"fmt"
	"os"
	"strings"
	"testing"
)

func TestWorkerServiceFlagsRejectMixedPrivileges(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	args := []string{
		"--serve-worker-operations", "--socket", "/run/codemcp/broker.sock",
		"--broker-uid", fmt.Sprint(os.Getuid() + 1), "--controller-uid", fmt.Sprint(os.Getuid() + 2),
		"--socket-gid", fmt.Sprint(os.Getgid() + 3), "--broker-gid", fmt.Sprint(os.Getgid() + 1),
		"--controller-gid", fmt.Sprint(os.Getgid() + 2),
		"--worker-grant-key-file", "/var/lib/codemcp/grant.key",
		"--worker-grant-nonce-dir", "/var/lib/codemcp/grant-nonces",
		"--worker-lease-dir", "/var/lib/codemcp/leases",
		"--worker-staging-parent", "/var/lib/codemcp/staging",
		"--worker-helper-path", "/usr/libexec/codemcp-worker-helper",
		"--operator-config-root", "/home/operator/.cm",
	}
	for _, extra := range [][]string{
		{"--status"}, {"--diagnose"}, {"--inspect-scope"}, {"--serve-scoped-inspection"},
		{"--verify-storage"}, {"--preview-provisioning"}, {"--inspect-provisioning"},
		{"--worker-uid", "1003"}, {"--key-file", "/var/lib/codemcp/key"},
		{"--scope-auth-key-file", "/var/lib/codemcp/scope.key"},
	} {
		if err := run(t.Context(), append(append([]string{}, args...), extra...)); err == nil || !strings.Contains(err.Error(), "worker service requires only") {
			t.Fatalf("mixed worker service flags accepted or misclassified %v: %v", extra, err)
		}
	}
	if err := run(t.Context(), []string{"--worker-grant-key-file", "/var/lib/codemcp/grant.key"}); err == nil ||
		!strings.Contains(err.Error(), "requires --serve-worker-operations") {
		t.Fatalf("worker grant configuration accepted without service operation: %v", err)
	}
	if err := run(t.Context(), []string{"--worker-supervisor-id", strings.Repeat("a", 64)}); err == nil ||
		!strings.Contains(err.Error(), "requires --serve-worker-operations") {
		t.Fatalf("supervisor configuration accepted without worker service: %v", err)
	}
	for _, bad := range []string{"malformed", strings.Repeat("A", 64), strings.Repeat("a", 63), strings.Repeat("z", 64)} {
		if err := run(t.Context(), append(append([]string{}, args...), "--worker-supervisor-id", bad)); err == nil {
			t.Fatalf("invalid supervisor digest admitted: %q", bad)
		}
	}
}
