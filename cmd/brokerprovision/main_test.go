package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker/provision"
)

func reviewedSyntheticPlan(t *testing.T) (string, string) {
	t.Helper()
	plan := provision.LinuxProvisioningPlan{
		Operation: provision.Install, Platform: provision.PlatformLinux,
		ReadOnly: true, OperatorApprovalRequired: true, ExecutionSupported: false,
		Unit: provision.LinuxServiceUnit{Path: "/etc/systemd/system/codemcp-credential-broker.service"},
		Steps: []provision.LinuxProvisioningStep{
			{Kind: provision.StepReviewUnit, Target: "/etc/systemd/system/codemcp-credential-broker.service"},
			{Kind: provision.StepPreserveArtifact, Target: "/var/lib/codemcp/broker/vault.db"},
			{Kind: provision.StepPreserveArtifact, Target: "/var/lib/codemcp/broker/vault.db-wal"},
			{Kind: provision.StepPreserveArtifact, Target: "/var/lib/codemcp/broker/vault.db-shm"},
			{Kind: provision.StepPreserveArtifact, Target: "/var/lib/codemcp/broker/key"},
		},
	}
	digest, err := provision.LinuxProvisioningDigest(plan)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(map[string]any{
		"os_review": plan, "os_review_sha256": digest, "native_worker_ready": false,
		"read_only": true, "operator_review_required": true,
		"protected_credentials_ready": false, "privileged_changes_applied": false,
	})
	if err != nil {
		t.Fatal(err)
	}
	filename := filepath.Join(t.TempDir(), "review.json")
	if err := os.WriteFile(filename, data, 0600); err != nil {
		t.Fatal(err)
	}
	return filename, digest
}

func TestReviewDryRunNeverExecutes(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	file, digest := reviewedSyntheticPlan(t)
	args := []string{"--review-file", file, "--review-sha256", digest, "--operation", "install", "--operator-reviewed", "--dry-run"}
	var out, errs bytes.Buffer
	if err := run(context.Background(), args, &out, &errs); err != nil {
		t.Fatal(err)
	}
	var result provision.LinuxExecutionResult
	if err := json.Unmarshal(out.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result.Executed || !result.AdminRequired || !result.DryRun || result.PlanSHA256 != digest || len(result.Steps) != 5 {
		t.Fatalf("review pretended privileged install executed: %+v", result)
	}
	for _, mutate := range []func([]string) []string{
		func(s []string) []string { return s[:len(s)-1] },
		func(s []string) []string { return s[:len(s)-2] },
		func(s []string) []string { s[3] = strings.Repeat("0", 64); return s },
		func(s []string) []string { s[5] = "uninstall"; return s },
		func(s []string) []string { return append(s, "--apply") },
	} {
		var forbidden bytes.Buffer
		modified := mutate(append([]string(nil), args...))
		if err := run(context.Background(), modified, &forbidden, &errs); err == nil || forbidden.Len() != 0 {
			t.Fatalf("unsafe invocation accepted: %v %q", modified, forbidden.String())
		}
	}
}

func TestReviewRejectsAmbiguousJSONAndOversize(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, raw := range []string{
		"{} {}", "{\"os_review\":{},\"os_review\":{}}", "{\"os_review\":{},\"OS_REVIEW\":{}}",
		"{\"os_review\":{\"operation\":\"install\",\"Operation\":\"uninstall\"}}",
		"{\"os_review\":{},\"unapproved\":true} trailing",
		strings.Repeat("x", maxReviewBytes+1),
	} {
		if err := validateReviewJSON(strings.NewReader(raw)); !errors.Is(err, errInvalidReview) {
			t.Fatalf("ambiguous input accepted: %q: %v", raw[:min(len(raw), 80)], err)
		}
	}
}

func TestReviewRejectsSymlinksAndNonregularFiles(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	filename, digest := reviewedSyntheticPlan(t)
	link := filename + "-symlink"
	if err := os.Symlink(filename, link); err != nil {
		t.Fatal(err)
	}
	args := []string{"--review-file", link, "--review-sha256", digest, "--operation", "install", "--operator-reviewed", "--dry-run"}
	var out, stderr bytes.Buffer
	if err := run(context.Background(), args, &out, &stderr); !errors.Is(err, errInvalidReview) || out.Len() != 0 {
		t.Fatalf("symlink accepted as reviewed file: %v, %q", err, out.String())
	}
	args[1] = filepath.Dir(filename)
	if err := run(context.Background(), args, &out, &stderr); !errors.Is(err, errInvalidReview) || out.Len() != 0 {
		t.Fatalf("directory accepted as reviewed file: %v, %q", err, out.String())
	}
}
