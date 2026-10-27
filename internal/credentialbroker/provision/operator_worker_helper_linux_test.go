//go:build linux

package provision

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

func helperTestPolicy() LinuxWorkerHelperPolicy {
	digest := sha256.Sum256([]byte("pinned-helper"))
	p := LinuxWorkerHelperPolicy{
		ExecStart:       "/usr/local/bin/codemcp-worker-helper",
		SHA256:          hex.EncodeToString(digest[:]),
		SocketPath:      "/run/codemcp/worker-helper/nonce.sock",
		ReplayDirectory: "/var/lib/codemcp/worker-helper-replay",
		StagingParent:   "/var/lib/codemcp/worker-staging",
		LeaseDirectory:  "/var/lib/codemcp/worker-leases",
	}
	configDigest := sha256.Sum256(helperTestConfig(operatorPreviewFixture(), p))
	p.ConfigSHA256 = hex.EncodeToString(configDigest[:])
	return p
}

func helperTestConfig(req OperatorPreviewRequest, p LinuxWorkerHelperPolicy) []byte {
	data, err := json.Marshal(worker.LinuxHelperPolicy{
		Version: worker.LinuxHelperPolicyVersion,
		Config: worker.Config{
			BrokerUID: uint32(req.Principals.Broker.UID), BrokerGID: uint32(req.Principals.Broker.GID),
			ControllerUID: uint32(req.Principals.Controller.UID), ControllerGID: uint32(req.Principals.Controller.GID),
			StagingParent: p.StagingParent, LeaseDir: p.LeaseDirectory, OperatorConfigRoots: req.OperatorConfigRoots,
		},
		Socket: p.SocketPath, KeyFile: "/etc/codemcp/worker-helper-key/key", NonceDir: p.ReplayDirectory,
		Process: p.Process,
	})
	if err != nil {
		panic(err)
	}
	return data
}

func helperTestProbe(req OperatorPreviewRequest, p LinuxWorkerHelperPolicy) linuxProvisionProbe {
	probe := linuxPlanProbe(req, false, false)
	base := probe.lstat
	probe.lstat = func(path string) (os.FileInfo, error) {
		if path == linuxWorkerHelperUnit || path == linuxWorkerHelperProvenance {
			return provisioningFileInfo{mode: 0644, link: 1}, nil
		}
		if path == linuxWorkerHelperPolicyFile {
			return provisioningFileInfo{mode: 0400, link: 1}, nil
		}
		if path == filepath.Dir(linuxWorkerHelperPolicyFile) {
			return provisioningFileInfo{mode: os.ModeDir | 0700, link: 1}, nil
		}
		if path == p.ExecStart {
			return provisioningFileInfo{mode: 0755, link: 1}, nil
		}
		if path == "/" || path == "/usr" || path == "/usr/local" || path == "/usr/local/bin" ||
			path == "/etc/codemcp" || path == "/var" || path == "/var/lib" || path == "/var/lib/codemcp" ||
			path == "/run" || path == "/run/codemcp" {
			return provisioningFileInfo{mode: os.ModeDir | 0755, link: 1}, nil
		}
		if path == "/run/codemcp/worker-helper" {
			return provisioningFileInfo{mode: os.ModeDir | 0710, gid: uint32(req.Principals.Broker.GID), link: 1}, nil
		}
		if path == p.StagingParent {
			return provisioningFileInfo{mode: os.ModeDir | 0711, uid: uint32(req.Principals.Controller.UID), gid: uint32(req.Principals.Broker.GID), link: 2}, nil
		}
		if path == p.LeaseDirectory {
			return provisioningFileInfo{mode: os.ModeDir | 0700, uid: uint32(req.Principals.Broker.UID), gid: uint32(req.Principals.Broker.GID), link: 2}, nil
		}
		if path == p.ReplayDirectory {
			return provisioningFileInfo{mode: os.ModeDir | 0700, link: 1}, nil
		}
		if path == p.SocketPath {
			return provisioningFileInfo{mode: os.ModeSocket | 0660, gid: uint32(req.Principals.Broker.GID), link: 1}, nil
		}
		return base(path)
	}
	probe.readDir = func(string) ([]os.DirEntry, error) { return nil, nil }
	probe.readFile = func(path string, _ int64) ([]byte, error) {
		switch path {
		case linuxWorkerHelperUnit:
			var b strings.Builder
			b.WriteString("[Service]\n")
			for _, key := range []string{"Type", "User", "Group", "ExecStart", "NoNewPrivileges", "PrivateTmp", "PrivateDevices",
				"ProtectSystem", "ProtectHome", "ProtectKernelTunables", "ProtectKernelModules", "ProtectControlGroups",
				"RestrictSUIDSGID", "LockPersonality", "CapabilityBoundingSet", "AmbientCapabilities", "UMask",
				"ReadWritePaths", "ReadOnlyPaths", "BindPaths", "RestrictAddressFamilies", "SystemCallArchitectures", "RestrictRealtime",
				"MemoryDenyWriteExecute", "ProtectProc"} {
				if value, present := helperRequirements(p)[key]; present {
					b.WriteString(key + "=" + value + "\n")
				}
			}
			return []byte(b.String()), nil
		case linuxWorkerHelperProvenance:
			return []byte("exec_start=" + p.ExecStart + "\nsha256=" + p.SHA256 + "\nconfig_sha256=" + p.ConfigSHA256 + "\n"), nil
		case p.ExecStart:
			return []byte("pinned-helper"), nil
		case linuxWorkerHelperPolicyFile:
			return helperTestConfig(req, p), nil
		}
		return nil, os.ErrNotExist
	}
	return probe
}

func TestWorkerHelperOptionalLegacyPreview(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	probe := linuxPlanProbe(req, false, false)
	plan, err := buildLinuxPlanWithProbe(req, probe)
	if err != nil || plan.WorkerHelper != nil {
		t.Fatalf("legacy: %+v %v", plan.WorkerHelper, err)
	}
}

func TestWorkerHelperSourceAndEffectiveEvidence(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	p := helperTestPolicy()
	req.WorkerHelper = &p
	probe := helperTestProbe(req, p)
	plan, err := buildLinuxPlanWithProbe(req, probe)
	if err != nil {
		t.Fatal(err)
	}
	h := plan.WorkerHelper
	if h == nil || !h.Unit.ContentVerified || !h.Unit.BinaryVerified || !h.Unit.PolicyOriginVerified || !h.ConfigVerified ||
		!h.SocketDirectoryVerified || !h.SocketVerified || !h.ReplayDirectoryVerified || h.EffectiveVerified || plan.ExecutionSupported {
		t.Fatalf("unsafe helper review: %+v", h)
	}
	probe.helperSystemdShow = func() ([]byte, error) { return nil, errors.New("systemd unavailable") }
	plan, err = buildLinuxPlanWithProbe(req, probe)
	if err != nil || plan.WorkerHelper.EffectiveVerified || plan.WorkerHelper.VerificationBlocker == "" {
		t.Fatalf("missing evidence must fail closed: %+v %v", plan.WorkerHelper, err)
	}
}

func TestWorkerHelperProcessConfigCannotClaimUnverifiedCgroupReadiness(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	p := helperTestPolicy()
	policy := worker.LinuxHelperPolicy{}
	if err := json.Unmarshal(helperTestConfig(req, p), &policy); err != nil {
		t.Fatal(err)
	}
	policy.Process = &worker.LinuxProcessSupervisorConfig{
		WorkspaceRoots: []string{"/srv/codemcp/workspace"},
		StateDirectory: "/var/lib/codemcp/worker-process-records",
		CgroupRoot:     "/sys/fs/cgroup/codemcp-worker",
		MaxProcesses:   32, MaxMemoryBytes: 256 << 20,
	}
	p.Process = policy.Process
	data, err := json.Marshal(policy)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(data)
	p.ConfigSHA256 = hex.EncodeToString(digest[:])
	req.WorkerHelper = &p
	probe := helperTestProbe(req, p)
	read := probe.readFile
	probe.readFile = func(path string, limit int64) ([]byte, error) {
		if path == linuxWorkerHelperPolicyFile {
			return data, nil
		}
		return read(path, limit)
	}
	plan, err := buildLinuxPlanWithProbe(req, probe)
	if err != nil || plan.WorkerHelper == nil || !plan.WorkerHelper.ConfigVerified ||
		plan.WorkerHelper.EffectiveVerified || plan.WorkerHelper.VerificationBlocker != "helper_effective_systemd_unverified" ||
		plan.WorkerHelper.Process == nil || plan.WorkerHelper.Process.KernelAuthorityVerified || plan.WorkerHelper.Process.MountNamespaceVerified ||
		plan.ExecutionSupported {
		t.Fatalf("unreviewed process-cgroup policy incorrectly certified: %+v %v", plan.WorkerHelper, err)
	}
}

func helperProcessPolicyFixture(req OperatorPreviewRequest) LinuxWorkerHelperPolicy {
	p := helperTestPolicy()
	p.Process = &worker.LinuxProcessSupervisorConfig{
		WorkspaceRoots: []string{"/srv/codemcp/workspace"},
		StateDirectory: "/var/lib/codemcp/worker-process-records", CgroupRoot: "/sys/fs/cgroup/codemcp-worker",
		MaxProcesses: 32, MaxMemoryBytes: 256 << 20,
	}
	digest := sha256.Sum256(helperTestConfig(req, p))
	p.ConfigSHA256 = hex.EncodeToString(digest[:])
	return p
}

func TestWorkerHelperProcessReviewProjectsBoundedNativeServiceScope(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	p := helperProcessPolicyFixture(req)
	req.WorkerHelper = &p
	plan, err := buildLinuxPlanWithProbe(req, helperTestProbe(req, p))
	if err != nil {
		t.Fatal(err)
	}
	review := plan.WorkerHelper
	for key, want := range map[string]string{
		"ProtectSystem": "strict", "ProtectHome": "tmpfs", "PrivateTmp": "yes", "ProtectControlGroups": "no",
		"ReadOnlyPaths":  "/sys/fs/cgroup",
		"ReadWritePaths": "/run/codemcp/worker-helper /var/lib/codemcp/worker-helper-replay /var/lib/codemcp/worker-staging /var/lib/codemcp/worker-process-records /sys/fs/cgroup/codemcp-worker /srv/codemcp/workspace",
		"BindPaths":      "/srv/codemcp/workspace",
	} {
		if review.Unit.RequiredDirectives[key] != want {
			t.Fatalf("native service scope %s = %q, want %q", key, review.Unit.RequiredDirectives[key], want)
		}
	}
	if review.Process == nil || !review.Process.Config.Equal(*p.Process) || review.Process.KernelAuthorityVerified ||
		review.Process.MountNamespaceVerified || review.EffectiveVerified || plan.ExecutionSupported {
		t.Fatalf("process proposal asserted host authority: %+v", review)
	}
	state, cgroup := false, false
	for _, step := range plan.Steps {
		if step.Target == p.Process.StateDirectory && step.Kind == StepCreateDirectory && step.Mode == "0700" && step.Principal.Account == "root" {
			state = true
		}
		if step.Target == p.Process.CgroupRoot && step.Kind == StepReviewCgroup && step.Principal.Account == "root" {
			cgroup = true
		}
	}
	if !state || !cgroup {
		t.Fatalf("missing process resources: state=%t cgroup=%t", state, cgroup)
	}
	digest, err := LinuxProvisioningDigest(plan)
	if err != nil {
		t.Fatal(err)
	}
	intent := LinuxExecutionRequest{Intent: LinuxExecutionIntent{Operation: req.Operation, PlanSHA256: digest, OperatorVerified: true}, DryRun: true}
	if result, err := EvaluateLinuxProvisioningExecution(plan, intent); err != nil || result.Executed || !result.AdminRequired {
		t.Fatalf("offline process review rejected bounded read-only steps: %+v %v", result, err)
	}
	for i, step := range plan.Steps {
		if step.Kind == StepReviewCgroup {
			plan.Steps[i].Target += "-other"
			digest, _ = LinuxProvisioningDigest(plan)
			intent.Intent.PlanSHA256 = digest
			if _, err := EvaluateLinuxProvisioningExecution(plan, intent); !errors.Is(err, ErrUnsafePath) {
				t.Fatalf("cgroup review escaped the projected process scope: %v", err)
			}
			break
		}
	}
}

func TestWorkerHelperProcessReviewRejectsRepinnedPolicyDrift(t *testing.T) {
	for name, edit := range map[string]func(*worker.LinuxProcessSupervisorConfig){
		"state":         func(c *worker.LinuxProcessSupervisorConfig) { c.StateDirectory += "-other" },
		"cgroup":        func(c *worker.LinuxProcessSupervisorConfig) { c.CgroupRoot += "-other" },
		"process-limit": func(c *worker.LinuxProcessSupervisorConfig) { c.MaxProcesses++ },
		"memory-limit":  func(c *worker.LinuxProcessSupervisorConfig) { c.MaxMemoryBytes++ },
		"workspace":     func(c *worker.LinuxProcessSupervisorConfig) { c.WorkspaceRoots[0] += "-other" },
	} {
		t.Run(name, func(t *testing.T) {
			t.Setenv("CM_CONFIG_DIR", t.TempDir())
			req := operatorPreviewFixture()
			p := helperProcessPolicyFixture(req)
			var policy worker.LinuxHelperPolicy
			if err := json.Unmarshal(helperTestConfig(req, p), &policy); err != nil {
				t.Fatal(err)
			}
			edit(policy.Process)
			data, err := json.Marshal(policy)
			if err != nil {
				t.Fatal(err)
			}
			digest := sha256.Sum256(data)
			p.ConfigSHA256 = hex.EncodeToString(digest[:])
			req.WorkerHelper = &p
			probe := helperTestProbe(req, p)
			read := probe.readFile
			probe.readFile = func(path string, limit int64) ([]byte, error) {
				if path == linuxWorkerHelperPolicyFile {
					return data, nil
				}
				return read(path, limit)
			}
			if _, err := buildLinuxPlanWithProbe(req, probe); !errors.Is(err, ErrUnsafePath) {
				t.Fatalf("repinned process policy escaped explicit proposal: %v", err)
			}
		})
	}
}

func TestWorkerHelperProcessReviewSupportsLiteralWorkspacePaths(t *testing.T) {
	for _, root := range []string{"/srv/workspace with spaces", "/srv/workspace with \"quotes\""} {
		t.Run(root, func(t *testing.T) {
			t.Setenv("CM_CONFIG_DIR", t.TempDir())
			req := operatorPreviewFixture()
			p := helperProcessPolicyFixture(req)
			p.Process.WorkspaceRoots = []string{root}
			digest := sha256.Sum256(helperTestConfig(req, p))
			p.ConfigSHA256 = hex.EncodeToString(digest[:])
			req.WorkerHelper = &p
			plan, err := buildLinuxPlanWithProbe(req, helperTestProbe(req, p))
			if err != nil || plan.WorkerHelper == nil || !plan.WorkerHelper.ConfigVerified || plan.WorkerHelper.EffectiveVerified {
				t.Fatalf("literal workspace scope was rejected or promoted: %+v %v", plan.WorkerHelper, err)
			}
			binding := plan.WorkerHelper.Unit.RequiredDirectives["BindPaths"]
			if !systemdBindPathsMatch(root+":"+root+":rbind", binding) {
				t.Fatalf("unit binding differs from the literal workspace: %q", binding)
			}
		})
	}
}

func TestWorkerHelperProcessEffectiveUnitStillRequiresKernelAcceptance(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	p := helperProcessPolicyFixture(req)
	req.WorkerHelper = &p
	for _, change := range []string{"valid", "writable-cgroup-root", "missing-readonly-root", "hidden-home", "private-tmp", "unrelated-var", "unapproved-workspace"} {
		t.Run(change, func(t *testing.T) {
			probe := helperTestProbe(req, p)
			lstat := probe.lstat
			probe.lstat = func(path string) (os.FileInfo, error) {
				if path == p.Process.StateDirectory {
					return provisioningFileInfo{mode: os.ModeDir | 0700, link: 2}, nil
				}
				if path == "/sys" || path == "/sys/fs" || path == "/sys/fs/cgroup" || path == p.Process.CgroupRoot {
					return provisioningFileInfo{mode: os.ModeDir | 0755, link: 2}, nil
				}
				return lstat(path)
			}
			probe.helperSystemdShow = func() ([]byte, error) {
				values := helperRequirements(p)
				var bindings []string
				for _, root := range p.Process.WorkspaceRoots {
					bindings = append(bindings, root+":"+root+":rbind")
				}
				values["BindPaths"] = strings.Join(bindings, " ")
				for key, value := range map[string]string{"Id": "codemcp-worker-helper.service", "LoadState": "loaded", "ActiveState": "active",
					"SubState": "running", "UnitFileState": "enabled", "FragmentPath": linuxWorkerHelperUnit, "DropInPaths": "",
					"SupplementaryGroups": "", "DynamicUser": "no", "MainPID": "12345"} {
					values[key] = value
				}
				switch change {
				case "writable-cgroup-root":
					values["ReadWritePaths"] += " /sys/fs/cgroup"
				case "missing-readonly-root":
					values["ReadOnlyPaths"] = ""
				case "hidden-home":
					values["ProtectHome"] = "yes"
				case "private-tmp":
					values["PrivateTmp"] = "no"
				case "unrelated-var":
					values["ReadWritePaths"] += " /var/lib/unrelated"
				case "unapproved-workspace":
					values["BindPaths"] += " /srv/other-project:/srv/other-project:rbind"
				}
				var lines []string
				for _, key := range helperShowKeys {
					lines = append(lines, key+"="+values[key])
				}
				return []byte(strings.Join(lines, "\n") + "\n"), nil
			}
			probe.processStatus = func(int) ([]byte, error) {
				return []byte("Uid:\t0 0 0 0\nGid:\t0 0 0 0\nGroups:\t\nCapEff:\t00000000000000cb\nCapPrm:\t00000000000000cb\nCapBnd:\t00000000000000cb\nCapAmb:\t0000000000000000\nCapInh:\t0000000000000000\nNoNewPrivs:\t1\n"), nil
			}
			plan, err := buildLinuxPlanWithProbe(req, probe)
			if err != nil {
				t.Fatal(err)
			}
			h := plan.WorkerHelper
			if h.Process == nil || h.Process.EffectiveUnitVerified != (change == "valid") || h.EffectiveVerified ||
				h.Process.KernelAuthorityVerified || h.Process.MountNamespaceVerified || plan.ExecutionSupported {
				t.Fatalf("unverified process kernel authority was accepted: %+v", h)
			}
			if change == "valid" && (!h.Process.StateDirectoryVerified || !h.Process.CgroupMetadataVerified ||
				h.VerificationBlocker != "helper_process_kernel_authority_unverified") {
				t.Fatalf("source/effective evidence lost kernel acceptance boundary: %+v", h)
			}
		})
	}
}

func TestWorkerHelperProcessReviewRejectsUnsafeResourceScope(t *testing.T) {
	for name, edit := range map[string]func(*worker.LinuxProcessSupervisorConfig){
		"broad-cgroup": func(c *worker.LinuxProcessSupervisorConfig) { c.CgroupRoot = "/sys/fs/cgroup" },
		"state-in-replay": func(c *worker.LinuxProcessSupervisorConfig) {
			c.StateDirectory = "/var/lib/codemcp/worker-helper-replay/records"
		},
		"state-outside-service": func(c *worker.LinuxProcessSupervisorConfig) { c.StateDirectory = "/tmp/records" },
		"unbounded-processes":   func(c *worker.LinuxProcessSupervisorConfig) { c.MaxProcesses = 0 },
		"unbounded-memory":      func(c *worker.LinuxProcessSupervisorConfig) { c.MaxMemoryBytes = 0 },
		"workspace-policy-parent": func(c *worker.LinuxProcessSupervisorConfig) {
			c.WorkspaceRoots = []string{filepath.Dir(linuxWorkerHelperPolicyFile)}
		},
		"workspace-policy-child": func(c *worker.LinuxProcessSupervisorConfig) { c.WorkspaceRoots = []string{linuxWorkerHelperPolicyFile} },
	} {
		t.Run(name, func(t *testing.T) {
			t.Setenv("CM_CONFIG_DIR", t.TempDir())
			req := operatorPreviewFixture()
			p := helperProcessPolicyFixture(req)
			edit(p.Process)
			if err := validateWorkerHelperPolicy(p, req); !errors.Is(err, ErrUnsafePath) {
				t.Fatalf("unsafe process authority was proposed: %v", err)
			}
		})
	}
}

func TestWorkerHelperSocketEvidenceFailClosed(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	p := helperTestPolicy()
	req.WorkerHelper = &p
	for _, mode := range []os.FileMode{0, os.ModeSymlink | 0600, os.ModeSocket | 0666} {
		probe := helperTestProbe(req, p)
		original := probe.lstat
		probe.lstat = func(path string) (os.FileInfo, error) {
			if path == p.SocketPath {
				if mode == 0 {
					return nil, os.ErrNotExist
				}
				return provisioningFileInfo{mode: mode, link: 1}, nil
			}
			return original(path)
		}
		plan, err := buildLinuxPlanWithProbe(req, probe)
		if mode == 0 {
			if err != nil || plan.WorkerHelper.SocketVerified || plan.WorkerHelper.EffectiveVerified {
				t.Fatalf("missing socket: %+v %v", plan.WorkerHelper, err)
			}
		} else if !errors.Is(err, ErrUnsafePath) {
			t.Fatalf("unsafe socket mode %v: %v", mode, err)
		}
	}
}

func TestWorkerHelperRejectsUnsafeLocationsAndPolicy(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	base := helperTestPolicy()
	for _, mutate := range []func(*LinuxWorkerHelperPolicy){
		func(p *LinuxWorkerHelperPolicy) { p.SocketPath = req.Storage.KeyPath },
		func(p *LinuxWorkerHelperPolicy) { p.ReplayDirectory = req.Storage.StorageRoot },
		func(p *LinuxWorkerHelperPolicy) { p.ExecStart = req.Runtime.Worker + "/helper" },
		func(p *LinuxWorkerHelperPolicy) { p.SHA256 = strings.Repeat("0", 64) + "x" },
		func(p *LinuxWorkerHelperPolicy) { p.ExecStart = "/tmp/helper" },
		func(p *LinuxWorkerHelperPolicy) { p.StagingParent = "/" },
		func(p *LinuxWorkerHelperPolicy) { p.StagingParent = req.Storage.StorageRoot },
		func(p *LinuxWorkerHelperPolicy) { p.LeaseDirectory = p.StagingParent + "/leases" },
		func(p *LinuxWorkerHelperPolicy) { p.LeaseDirectory = req.Runtime.Worker },
	} {
		p := base
		mutate(&p)
		if err := validateWorkerHelperPolicy(p, req); err == nil {
			t.Fatalf("accepted unsafe policy: %+v", p)
		}
	}
}

func TestWorkerHelperRejectsUnitEnvironmentAndArguments(t *testing.T) {
	p := helperTestPolicy()
	expected := helperRequirements(p)
	var b strings.Builder
	b.WriteString("[Service]\n")
	for key, value := range expected {
		b.WriteString(key + "=" + value + "\n")
	}
	if err := validateHelperUnitContents([]byte(b.String()), expected); err != nil {
		t.Fatal(err)
	}
	for _, line := range []string{"Environment=SECRET=weak\n", "ExecStart=/bin/false\n", "EnvironmentFile=/tmp/secret\n"} {
		if err := validateHelperUnitContents([]byte(b.String()+line), expected); err == nil {
			t.Fatalf("allowed %q", line)
		}
	}
}

func TestWorkerHelperProcessCapabilities(t *testing.T) {
	valid := "Uid:\t0 0 0 0\nGid:\t0 0 0 0\nGroups:\t\nCapEff:\t00000000000000cb\nCapPrm:\t00000000000000cb\nCapBnd:\t00000000000000cb\nCapAmb:\t0000000000000000\nCapInh:\t0000000000000000\nNoNewPrivs:\t1\n"
	if !rootHelperCredentials([]byte(valid)) {
		t.Fatal("expected exact helper capabilities")
	}
	for _, bad := range []string{
		strings.Replace(valid, "00000000000000cb", "00000000000000c9", 1),
		strings.Replace(valid, "00000000000000cb", "00000000000000c1", 1),
		strings.Replace(valid, "Uid:\t0 0 0 0", "Uid:\t0 0 1000 0", 1),
		strings.Replace(valid, "Groups:\t", "Groups:\t1000", 1),
		strings.Replace(valid, "NoNewPrivs:\t1", "NoNewPrivs:\t0", 1),
		valid + "CapEff:\t00000000000000cb\n",
	} {
		if rootHelperCredentials([]byte(bad)) {
			t.Fatal("accepted unsafe process credentials")
		}
	}
}

func TestWorkerHelperRejectsRepinnedMismatchedRuntimePolicy(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, tc := range []struct {
		name string
		edit func(*worker.LinuxHelperPolicy)
	}{
		{"broker_uid", func(p *worker.LinuxHelperPolicy) { p.Config.BrokerUID++ }},
		{"broker_gid", func(p *worker.LinuxHelperPolicy) { p.Config.BrokerGID++ }},
		{"controller_uid", func(p *worker.LinuxHelperPolicy) { p.Config.ControllerUID++ }},
		{"controller_gid", func(p *worker.LinuxHelperPolicy) { p.Config.ControllerGID++ }},
		{"staging", func(p *worker.LinuxHelperPolicy) { p.Config.StagingParent += "-other" }},
		{"leases", func(p *worker.LinuxHelperPolicy) { p.Config.LeaseDir += "-other" }},
		{"socket", func(p *worker.LinuxHelperPolicy) { p.Socket += "-other" }},
		{"operator_roots", func(p *worker.LinuxHelperPolicy) { p.Config.OperatorConfigRoots = []string{"/home/other/.cm"} }},
		{"reserved_identity", func(p *worker.LinuxHelperPolicy) { p.Config.ControllerUID = ^uint32(0) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := operatorPreviewFixture()
			p := helperTestPolicy()
			policy, err := worker.DecodeLinuxHelperPolicy(helperTestConfig(req, p))
			if err != nil {
				t.Fatal(err)
			}
			tc.edit(&policy)
			data, err := json.Marshal(policy)
			if err != nil {
				t.Fatal(err)
			}
			digest := sha256.Sum256(data)
			p.ConfigSHA256 = hex.EncodeToString(digest[:])
			req.WorkerHelper = &p
			probe := helperTestProbe(req, p)
			original := probe.readFile
			probe.readFile = func(path string, limit int64) ([]byte, error) {
				if path == linuxWorkerHelperPolicyFile {
					return data, nil
				}
				return original(path, limit)
			}
			if _, err := buildLinuxPlanWithProbe(req, probe); !errors.Is(err, ErrUnsafePath) {
				t.Fatalf("hash-pinned policy changed proposal scope: %v", err)
			}
		})
	}
}

func TestWorkerHelperDirectoryReviewMatchesRuntimePermissions(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	p := helperTestPolicy()
	req.WorkerHelper = &p
	plan, err := buildLinuxPlanWithProbe(req, helperTestProbe(req, p))
	if err != nil {
		t.Fatal(err)
	}
	if got := plan.WorkerHelper.Unit.RequiredDirectives["ReadWritePaths"]; got != "/run/codemcp/worker-helper /var/lib/codemcp/worker-helper-replay /var/lib/codemcp/worker-staging" {
		t.Fatalf("helper filesystem write scope = %q", got)
	}
	for _, want := range []LinuxProvisioningStep{
		{Kind: StepVerifyDirectory, Target: filepath.Dir(p.SocketPath), Principal: ExpectedPrincipal{Account: "root"}, Mode: "0710", Group: req.Principals.Broker.Account, GroupGID: req.Principals.Broker.GID},
		{Kind: StepVerifyDirectory, Target: p.ReplayDirectory, Principal: ExpectedPrincipal{Account: "root"}, Mode: "0700"},
		{Kind: StepVerifyDirectory, Target: p.StagingParent, Principal: req.Principals.Controller, Mode: "0711", Group: req.Principals.Broker.Account, GroupGID: req.Principals.Broker.GID},
		{Kind: StepVerifyDirectory, Target: p.LeaseDirectory, Principal: req.Principals.Broker, Mode: "0700"},
		{Kind: StepReviewSocket, Target: p.SocketPath, Principal: ExpectedPrincipal{Account: "root"}, Mode: "0660", Group: req.Principals.Broker.Account, GroupGID: req.Principals.Broker.GID},
	} {
		found := false
		for _, step := range plan.Steps {
			if step.Target == want.Target {
				found = step == want
			}
		}
		if !found {
			t.Fatalf("missing exact permission review: %+v", want)
		}
	}
	for _, bad := range []struct {
		path string
		info provisioningFileInfo
	}{
		{p.StagingParent, provisioningFileInfo{mode: os.ModeDir | 0710, uid: uint32(req.Principals.Controller.UID), gid: uint32(req.Principals.Broker.GID)}},
		{p.StagingParent, provisioningFileInfo{mode: os.ModeDir | 0700, uid: uint32(req.Principals.Controller.UID), gid: uint32(req.Principals.Controller.GID)}},
		{p.StagingParent, provisioningFileInfo{mode: os.ModeDir | 0770, uid: uint32(req.Principals.Controller.UID), gid: uint32(req.Principals.Broker.GID)}},
		{p.StagingParent, provisioningFileInfo{mode: os.ModeDir | 0711, uid: uint32(req.Principals.Worker.UID), gid: uint32(req.Principals.Broker.GID)}},
		{p.LeaseDirectory, provisioningFileInfo{mode: os.ModeDir | 0700, uid: uint32(req.Principals.Worker.UID), gid: uint32(req.Principals.Worker.GID)}},
	} {
		probe := helperTestProbe(req, p)
		base := probe.lstat
		probe.lstat = func(path string) (os.FileInfo, error) {
			if path == bad.path {
				return bad.info, nil
			}
			return base(path)
		}
		if _, err := buildLinuxPlanWithProbe(req, probe); !errors.Is(err, ErrUnsafePath) {
			t.Fatalf("unsafe resource permissions accepted: %+v %v", bad, err)
		}
	}
}

func TestWorkerHelperDirectoryReviewRejectsNonDirectoryReplacements(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	p := helperTestPolicy()
	req.WorkerHelper = &p
	for _, target := range []struct {
		path string
		mode os.FileMode
		gid  uint32
	}{
		{filepath.Dir(p.SocketPath), 0710, uint32(req.Principals.Broker.GID)},
		{p.ReplayDirectory, 0700, 0},
	} {
		for _, kind := range []os.FileMode{0, os.ModeSymlink, os.ModeNamedPipe, os.ModeSocket} {
			probe := helperTestProbe(req, p)
			base := probe.lstat
			probe.lstat = func(path string) (os.FileInfo, error) {
				if path == target.path {
					return provisioningFileInfo{mode: target.mode | kind, gid: target.gid, link: 1}, nil
				}
				return base(path)
			}
			if plan, err := buildLinuxPlanWithProbe(req, probe); !errors.Is(err, ErrUnsafePath) {
				t.Fatalf("non-directory helper resource accepted: path=%s kind=%s plan=%+v err=%v", target.path, kind, plan.WorkerHelper, err)
			}
		}
	}
}

func TestWorkerHelperEffectiveSystemdUsesExactExecutionAndWriteScope(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	p := helperTestPolicy()
	req.WorkerHelper = &p
	values := map[string]string{
		"Id": "codemcp-worker-helper.service", "LoadState": "loaded", "ActiveState": "active", "SubState": "running",
		"UnitFileState": "enabled", "FragmentPath": linuxWorkerHelperUnit, "DropInPaths": "", "User": "root", "Group": "root",
		"SupplementaryGroups": "", "DynamicUser": "no", "NoNewPrivileges": "yes", "PrivateTmp": "yes",
		"CapabilityBoundingSet": "cap_chown cap_dac_override cap_fowner cap_setgid cap_setuid", "AmbientCapabilities": "",
		"ReadWritePaths": p.StagingParent + " " + p.ReplayDirectory + " " + filepath.Dir(p.SocketPath), "MainPID": "12345",
		"ExecStart": "{ path=" + p.ExecStart + " ; argv[]=" + helperServiceCommand(p) + " ; ignore_errors=no ; start_time=[] ; stop_time=[] ; pid=12345 ; code=exited ; status=0/SUCCESS ; }",
		"Type":      "exec", "PrivateDevices": "yes", "ProtectSystem": "strict", "ProtectHome": "yes",
		"ProtectKernelTunables": "yes", "ProtectKernelModules": "yes", "ProtectControlGroups": "yes",
		"RestrictSUIDSGID": "yes", "LockPersonality": "yes", "UMask": "0077", "RestrictAddressFamilies": "AF_UNIX",
		"SystemCallArchitectures": "native", "RestrictRealtime": "yes", "MemoryDenyWriteExecute": "yes", "ProtectProc": "invisible",
	}
	weakened := map[string]string{
		"valid": "", "ExecStart": values["ExecStart"] + " unapproved", "ReadWritePaths": values["ReadWritePaths"] + " /etc",
		"CapabilityBoundingSet": values["CapabilityBoundingSet"] + " cap_sys_admin", "Type": "simple",
		"PrivateDevices": "no", "ProtectSystem": "no", "ProtectHome": "no", "ProtectKernelTunables": "no",
		"ProtectKernelModules": "no", "ProtectControlGroups": "no", "RestrictSUIDSGID": "no", "LockPersonality": "no",
		"UMask": "0022", "RestrictAddressFamilies": "AF_UNIX AF_INET", "SystemCallArchitectures": "native x86",
		"RestrictRealtime": "no", "MemoryDenyWriteExecute": "no", "ProtectProc": "default",
	}
	for field, replacement := range weakened {
		t.Run(field, func(t *testing.T) {
			probe := helperTestProbe(req, p)
			probe.helperSystemdShow = func() ([]byte, error) {
				var lines []string
				for _, key := range helperShowKeys {
					value := values[key]
					if key == field {
						value = replacement
					}
					lines = append(lines, key+"="+value)
				}
				return []byte(strings.Join(lines, "\n") + "\n"), nil
			}
			probe.processStatus = func(int) ([]byte, error) {
				return []byte("Uid:\t0 0 0 0\nGid:\t0 0 0 0\nGroups:\t\nCapEff:\t00000000000000cb\nCapPrm:\t00000000000000cb\nCapBnd:\t00000000000000cb\nCapAmb:\t0000000000000000\nCapInh:\t0000000000000000\nNoNewPrivs:\t1\n"), nil
			}
			plan, err := buildLinuxPlanWithProbe(req, probe)
			if err != nil {
				t.Fatal(err)
			}
			if plan.WorkerHelper.EffectiveVerified != (field == "valid") || plan.ExecutionSupported {
				t.Fatalf("unexpected runtime attestation for %s: %+v", field, plan.WorkerHelper)
			}
		})
	}
}
