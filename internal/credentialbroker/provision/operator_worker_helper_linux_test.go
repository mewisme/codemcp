//go:build linux

package provision

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func helperTestPolicy() LinuxWorkerHelperPolicy {
	digest := sha256.Sum256([]byte("pinned-helper"))
	configDigest := sha256.Sum256([]byte("pinned-helper-policy"))
	return LinuxWorkerHelperPolicy{
		ExecStart:       "/usr/local/bin/codemcp-worker-helper",
		SHA256:          hex.EncodeToString(digest[:]),
		ConfigSHA256:    hex.EncodeToString(configDigest[:]),
		SocketPath:      "/run/codemcp/worker-helper/nonce.sock",
		ReplayDirectory: "/var/lib/codemcp/worker-helper-replay",
	}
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
				"ReadWritePaths", "RestrictAddressFamilies", "SystemCallArchitectures", "RestrictRealtime",
				"MemoryDenyWriteExecute", "ProtectProc"} {
				b.WriteString(key + "=" + helperRequirements(p)[key] + "\n")
			}
			return []byte(b.String()), nil
		case linuxWorkerHelperProvenance:
			return []byte("exec_start=" + p.ExecStart + "\nsha256=" + p.SHA256 + "\nconfig_sha256=" + p.ConfigSHA256 + "\n"), nil
		case p.ExecStart:
			return []byte("pinned-helper"), nil
		case linuxWorkerHelperPolicyFile:
			return []byte("pinned-helper-policy"), nil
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
	valid := "Uid:\t0 0 0 0\nGid:\t0 0 0 0\nGroups:\t\nCapEff:\t00000000000000c9\nCapPrm:\t00000000000000c9\nCapBnd:\t00000000000000c9\nCapAmb:\t0000000000000000\nCapInh:\t0000000000000000\nNoNewPrivs:\t1\n"
	if !rootHelperCredentials([]byte(valid)) {
		t.Fatal("expected exact four root capabilities")
	}
	for _, bad := range []string{
		strings.Replace(valid, "00000000000000c9", "00000000000000c1", 1),
		strings.Replace(valid, "Uid:\t0 0 0 0", "Uid:\t0 0 1000 0", 1),
		strings.Replace(valid, "Groups:\t", "Groups:\t1000", 1),
		strings.Replace(valid, "NoNewPrivs:\t1", "NoNewPrivs:\t0", 1),
		valid + "CapEff:\t00000000000000c9\n",
	} {
		if rootHelperCredentials([]byte(bad)) {
			t.Fatal("accepted unsafe process credentials")
		}
	}
}
