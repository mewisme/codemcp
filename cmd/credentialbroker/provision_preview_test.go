package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker/provision"
	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

func TestProvisioningPreviewRequiresReadOnlyOperatorReview(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := provision.OperatorPreviewRequest{
		Operation: provision.Install, Platform: provision.PlatformLinux,
		Principals: provision.OperatorPrincipals{Broker: provision.ExpectedPrincipal{Account: "cm_broker", UID: 5001, GID: 5001}},
	}
	valid := provision.OperatorPreview{
		Operation: req.Operation, Platform: req.Platform, ReadOnly: true, OperatorReviewRequired: true,
		Principals: req.Principals, Actions: []provision.OperatorAction{{Kind: provision.ActionReviewService, Target: "credential_broker", Review: "operator_review"}},
	}
	validOS := provision.LinuxProvisioningPlan{
		Operation: req.Operation, Platform: req.Platform, ReadOnly: true, OperatorApprovalRequired: true,
		Steps: []provision.LinuxProvisioningStep{{Kind: provision.StepReviewUnit, Target: "/etc/systemd/system/codemcp-credential-broker.service"}},
	}
	build := func(provision.OperatorPreviewRequest) (provision.LinuxProvisioningPlan, error) { return validOS, nil }
	for _, tc := range []struct {
		name string
		edit func(*provision.OperatorPreview)
	}{
		{"writable", func(v *provision.OperatorPreview) { v.ReadOnly = false }},
		{"unreviewed", func(v *provision.OperatorPreview) { v.OperatorReviewRequired = false }},
		{"other_operation", func(v *provision.OperatorPreview) { v.Operation = provision.Uninstall }},
		{"other_platform", func(v *provision.OperatorPreview) { v.Platform = provision.PlatformWSL }},
		{"other_principals", func(v *provision.OperatorPreview) { v.Principals.Broker.UID = 5002 }},
		{"no_actions", func(v *provision.OperatorPreview) { v.Actions = nil }},
		{"automatic_action", func(v *provision.OperatorPreview) { v.Actions[0].Automatic = true }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result := valid
			result.Actions = append([]provision.OperatorAction(nil), valid.Actions...)
			tc.edit(&result)
			var out bytes.Buffer
			err := emitProvisioningPreview(context.Background(), &out, req, func(provision.OperatorPreviewRequest) (provision.OperatorPreview, error) { return result, nil }, build)
			if !errors.Is(err, errProvisioningPreviewUntrusted) || out.Len() != 0 {
				t.Fatalf("unsafe preview accepted: err=%v output=%q", err, out.String())
			}
		})
	}
	var out bytes.Buffer
	if err := emitProvisioningPreview(context.Background(), &out, req, func(provision.OperatorPreviewRequest) (provision.OperatorPreview, error) { return valid, nil }, build); err != nil {
		t.Fatal(err)
	}
	var decoded provisioningPreview
	if err := json.Unmarshal(out.Bytes(), &decoded); err != nil || !decoded.ReadOnly || !decoded.OperatorReviewRequired ||
		!decoded.OSReview.ReadOnly || !decoded.OSReview.OperatorApprovalRequired || decoded.OSReview.ExecutionSupported ||
		!strings.Contains(out.String(), "review_actions") {
		t.Fatalf("missing review manifest: %q err=%v", out.String(), err)
	}
	digest, err := provision.LinuxProvisioningDigest(validOS)
	if err != nil || decoded.OSReviewSHA256 != digest {
		t.Fatalf("operator preview digest mismatch: result=%q expected=%q err=%v", decoded.OSReviewSHA256, digest, err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(out.Bytes(), &fields); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"protected_credentials_ready", "native_worker_ready", "privileged_changes_applied"} {
		if string(fields[name]) != "false" {
			t.Fatalf("preview must not assert protected readiness or host mutations: %s=%s", name, fields[name])
		}
	}
	for _, tc := range []struct {
		name string
		edit func(*provision.LinuxProvisioningPlan)
	}{
		{"os_writable", func(v *provision.LinuxProvisioningPlan) { v.ReadOnly = false }},
		{"no_os_approval", func(v *provision.LinuxProvisioningPlan) { v.OperatorApprovalRequired = false }},
		{"executable", func(v *provision.LinuxProvisioningPlan) { v.ExecutionSupported = true }},
		{"os_wrong_platform", func(v *provision.LinuxProvisioningPlan) { v.Platform = provision.PlatformWindows }},
		{"os_no_steps", func(v *provision.LinuxProvisioningPlan) { v.Steps = nil }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			osPlan := validOS
			tc.edit(&osPlan)
			var output bytes.Buffer
			err := emitProvisioningPreview(context.Background(), &output, req,
				func(provision.OperatorPreviewRequest) (provision.OperatorPreview, error) { return valid, nil },
				func(provision.OperatorPreviewRequest) (provision.LinuxProvisioningPlan, error) { return osPlan, nil })
			if !errors.Is(err, errProvisioningPreviewUntrusted) || output.Len() != 0 {
				t.Fatalf("unsafe OS review accepted: err=%v output=%q", err, output.String())
			}
		})
	}
}

func TestProvisioningPreviewFlagsAreIsolated(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, args := range [][]string{
		{"--preview-provisioning", "--status"},
		{"--preview-provisioning", "--inspect-provisioning"},
		{"--preview-provisioning", "--verify-storage"},
		{"--preview-provisioning", "--diagnose"},
		{"--preview-provisioning", "--socket", "/run/codemcp/test.sock"},
		{"--runtime-worker", "/run/codemcp/worker"},
		{"--operator-config-root", "/home/example/.cm"},
		{"--provision-platform", "wsl"},
		{"--broker-account", "broker"},
		{"--broker-gid", "1001"},
		{"--broker-service-executable", "/usr/local/libexec/codemcp/credentialbroker"},
		{"--broker-service-sha256", strings.Repeat("a", 64)},
		{"--preview-provisioning", "--broker-service-executable", "/usr/local/libexec/codemcp/credentialbroker"},
		{"--preview-provisioning", "--broker-service-sha256", strings.Repeat("a", 64)},
		{"--provision-socket-path", "/run/codemcp/endpoint/broker.sock"},
		{"--provision-socket-group", "cm_ipc"},
		{"--provision-socket-gid", "6000"},
		{"--preview-provisioning", "--provision-socket-path", "/run/codemcp/endpoint/broker.sock"},
		{"--preview-provisioning", "--provision-socket-group", "cm_ipc"},
		{"--preview-provisioning", "--provision-socket-gid", "6000"},
		{"--helper-executable", "/usr/local/bin/codemcp-worker-helper"},
		{"--helper-sha256", strings.Repeat("a", 64)},
		{"--helper-config-sha256", strings.Repeat("b", 64)},
		{"--helper-socket", "/run/codemcp/worker-helper/verify.sock"},
		{"--helper-replay-dir", "/var/lib/codemcp/worker-helper-replay"},
		{"--helper-process-state-dir", "/var/lib/codemcp/worker-process-records"},
		{"--helper-process-cgroup-root", "/sys/fs/cgroup/codemcp-worker"},
		{"--helper-process-max-processes", "32"},
		{"--helper-process-max-memory-bytes", "268435456"},
		{"--helper-process-workspace-root", "/srv/codemcp/workspace"},
		{"--serve-worker-operations", "--helper-process-max-processes", "0"},
		{"--worker-staging-parent", "/var/lib/codemcp/worker-staging"},
		{"--worker-lease-dir", "/var/lib/codemcp/worker-leases"},
		{"--preview-provisioning", "--helper-executable", "/usr/local/bin/codemcp-worker-helper"},
		{"--preview-provisioning", "--helper-sha256", strings.Repeat("a", 64)},
		{"--preview-provisioning", "--helper-config-sha256", strings.Repeat("b", 64)},
		{"--preview-provisioning", "--helper-socket", "/run/codemcp/worker-helper/verify.sock"},
		{"--preview-provisioning", "--helper-replay-dir", "/var/lib/codemcp/worker-helper-replay"},
		{"--preview-provisioning", "--helper-process-state-dir", "/var/lib/codemcp/worker-process-records"},
		{"--preview-provisioning", "--helper-process-workspace-root", "/srv/codemcp/workspace"},
		{"--preview-provisioning", "--worker-staging-parent", "/var/lib/codemcp/worker-staging"},
		{"--preview-provisioning", "--worker-lease-dir", "/var/lib/codemcp/worker-leases"},
	} {
		if err := run(context.Background(), args); err == nil {
			t.Fatalf("mixed or unrequested provisioning preview flags accepted: %v", args)
		}
	}
}

func TestProvisioningPreviewFailsClosedBeforeOutput(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := provision.OperatorPreviewRequest{Operation: provision.Install, Platform: provision.PlatformLinux}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	called := false
	var output bytes.Buffer
	if err := emitProvisioningPreview(ctx, &output, req, func(provision.OperatorPreviewRequest) (provision.OperatorPreview, error) {
		called = true
		return provision.OperatorPreview{}, nil
	}, func(provision.OperatorPreviewRequest) (provision.LinuxProvisioningPlan, error) {
		called = true
		return provision.LinuxProvisioningPlan{}, nil
	}); !errors.Is(err, context.Canceled) || called || output.Len() != 0 {
		t.Fatalf("canceled preview accepted: err=%v called=%t output=%q", err, called, output.String())
	}
	if err := emitProvisioningPreview(context.Background(), &output, req, func(provision.OperatorPreviewRequest) (provision.OperatorPreview, error) {
		return provision.OperatorPreview{}, provision.ErrUnsafePath
	}, func(provision.OperatorPreviewRequest) (provision.LinuxProvisioningPlan, error) {
		return provision.LinuxProvisioningPlan{}, nil
	}); !errors.Is(err, provision.ErrUnsafePath) || output.Len() != 0 {
		t.Fatalf("failed preview emitted a manifest: err=%v output=%q", err, output.String())
	}
}

func TestProvisioningPreviewProcessScopeCannotClaimKernelAcceptance(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	process := worker.LinuxProcessSupervisorConfig{StateDirectory: "/var/lib/codemcp/process-records",
		CgroupRoot: "/sys/fs/cgroup/codemcp-worker", MaxProcesses: 32, MaxMemoryBytes: 256 << 20, WorkspaceRoots: []string{"/srv/project"}}
	helper := &provision.LinuxWorkerHelperPolicy{ExecStart: "/usr/local/bin/workerhelper", SHA256: strings.Repeat("a", 64),
		ConfigSHA256: strings.Repeat("b", 64), SocketPath: "/run/codemcp/worker-helper/helper.sock",
		ReplayDirectory: "/var/lib/codemcp/worker-helper-replay", StagingParent: "/var/lib/codemcp/staging", LeaseDirectory: "/var/lib/codemcp/leases", Process: &process}
	req := provision.OperatorPreviewRequest{Operation: provision.Install, Platform: provision.PlatformLinux, WorkerHelper: helper}
	for _, mode := range []string{"valid", "missing", "drift", "kernel", "mount", "effective"} {
		t.Run(mode, func(t *testing.T) {
			review := &provision.LinuxWorkerHelperReview{SocketPath: helper.SocketPath, ReplayDirectory: helper.ReplayDirectory,
				StagingParent: helper.StagingParent, LeaseDirectory: helper.LeaseDirectory, ExpectedConfigSHA256: helper.ConfigSHA256,
				Unit: provision.LinuxServiceUnit{ExpectedBinarySHA256: helper.SHA256,
					RequiredDirectives: map[string]string{"ExecStart": helper.ExecStart + " --policy=/etc/codemcp/worker-helper/service.json --serve"}},
				Process: &provision.LinuxWorkerProcessReview{Config: process}}
			switch mode {
			case "missing":
				review.Process = nil
			case "drift":
				review.Process.Config.MaxProcesses++
			case "kernel":
				review.Process.KernelAuthorityVerified = true
			case "mount":
				review.Process.MountNamespaceVerified = true
			case "effective":
				review.EffectiveVerified = true
			}
			var output bytes.Buffer
			err := emitProvisioningPreview(t.Context(), &output, req,
				func(provision.OperatorPreviewRequest) (provision.OperatorPreview, error) {
					return provision.OperatorPreview{Operation: req.Operation, Platform: req.Platform, ReadOnly: true, OperatorReviewRequired: true,
						Actions: []provision.OperatorAction{{Kind: provision.ActionReviewService, Target: "worker_helper", Review: "operator_review"}}}, nil
				}, func(provision.OperatorPreviewRequest) (provision.LinuxProvisioningPlan, error) {
					return provision.LinuxProvisioningPlan{Operation: req.Operation, Platform: req.Platform, ReadOnly: true, OperatorApprovalRequired: true,
						WorkerHelper: review, Steps: []provision.LinuxProvisioningStep{{Kind: provision.StepReviewCgroup, Target: process.CgroupRoot}}}, nil
				})
			if mode == "valid" {
				if err != nil || !strings.Contains(output.String(), `"native_worker_ready":false`) {
					t.Fatalf("read-only process proposal failed: %v %s", err, output.String())
				}
			} else if !errors.Is(err, errProvisioningPreviewUntrusted) || output.Len() != 0 {
				t.Fatalf("unverified or changed process authority was emitted: mode=%s err=%v output=%s", mode, err, output.String())
			}
		})
	}
}
