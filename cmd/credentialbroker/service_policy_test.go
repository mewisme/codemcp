package main

import (
	"context"
	"strings"
	"testing"
)

func TestServicePolicyRejectsModeAndArgumentOverrides(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, extra := range [][]string{
		{"--status"}, {"--serve-worker-operations"}, {"--preview-provisioning"},
		{"--broker-uid=31001"}, {"--worker-grant-key-file=/tmp/key"}, {"--diagnose"},
	} {
		args := append([]string{"--service-policy=/etc/codemcp/credential-broker/service.json"}, extra...)
		if err := run(context.Background(), args); err == nil || !strings.Contains(err.Error(), "cannot be combined") {
			t.Fatalf("service policy override accepted: %v: %v", extra, err)
		}
	}
	for _, args := range [][]string{
		{"--service-policy="}, {"--service-policy=/tmp/untrusted-policy.json"},
		{"--broker-service-config-sha256=" + strings.Repeat("a", 64)},
		{"--preview-provisioning", "--broker-service-config-sha256=" + strings.Repeat("a", 64)},
	} {
		if err := run(context.Background(), args); err == nil {
			t.Fatalf("untrusted policy accepted: %v", args)
		}
	}
}
