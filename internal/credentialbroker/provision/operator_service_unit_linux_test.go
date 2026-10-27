//go:build linux

package provision

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

const fixtureBrokerBinary = "/usr/local/libexec/codemcp/credentialbroker"

type fixtureUnitEntry string

func (f fixtureUnitEntry) Name() string      { return string(f) }
func (f fixtureUnitEntry) IsDir() bool       { return false }
func (f fixtureUnitEntry) Type() os.FileMode { return 0 }
func (f fixtureUnitEntry) Info() (os.FileInfo, error) {
	return provisioningFileInfo{mode: 0644, link: 1}, nil
}

func fixtureServiceContents(req OperatorPreviewRequest) []byte {
	required := linuxUnitRequirements(req)
	keys := make([]string, 0, len(required))
	for key := range required {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	lines := []string{"[Unit]", "Description=CodeMCP credential broker", "[Service]"}
	for _, key := range keys {
		lines = append(lines, key+"="+required[key])
	}
	lines = append(lines, "[Install]", "WantedBy=multi-user.target", "")
	return []byte(strings.Join(lines, "\n"))
}

func fixtureBrokerUnitProbe(req OperatorPreviewRequest, unit []byte, binary []byte) linuxProvisionProbe {
	p := linuxPlanProbe(req, true, true)
	if req.SocketAccess != nil {
		p = socketAccessProbe(req)
	}
	baseStat := p.lstat
	p.lstat = func(path string) (os.FileInfo, error) {
		if path == "/" || path == "/etc/codemcp" || path == "/usr" || path == "/usr/local" ||
			path == "/usr/local/libexec" || path == "/usr/local/libexec/codemcp" || path == "/etc/codemcp/credential-broker" {
			return provisioningFileInfo{mode: os.ModeDir | 0755, link: 1}, nil
		}
		if path == linuxBrokerPolicyPath {
			return provisioningFileInfo{mode: 0644, link: 1}, nil
		}
		if path == worker.LinuxBrokerPolicyPath {
			return provisioningFileInfo{mode: 0644, link: 1}, nil
		}
		if path == fixtureBrokerBinary {
			return provisioningFileInfo{mode: 0755, link: 1}, nil
		}
		return baseStat(path)
	}
	p.readFile = func(path string, _ int64) ([]byte, error) {
		switch path {
		case linuxBrokerPolicyPath:
			return []byte("exec_start=" + req.BrokerService.ExecStart + "\nsha256=" + req.BrokerService.SHA256 + "\nconfig_sha256=" + req.BrokerService.ConfigSHA256 + "\n"), nil
		case worker.LinuxBrokerPolicyPath:
			return json.Marshal(fixtureBrokerRuntime(req))
		case linuxBrokerServiceUnit:
			return append([]byte(nil), unit...), nil
		case fixtureBrokerBinary:
			return append([]byte(nil), binary...), nil
		}
		return nil, os.ErrNotExist
	}
	p.readDir = func(string) ([]os.DirEntry, error) { return nil, nil }
	return p
}

func fixtureBrokerPolicy(req *OperatorPreviewRequest, binary []byte) {
	if req.SocketAccess == nil {
		req.SocketAccess = socketAccessFixture().SocketAccess
	}
	digest := sha256.Sum256(binary)
	data, _ := json.Marshal(fixtureBrokerRuntime(*req))
	configDigest := sha256.Sum256(data)
	req.BrokerService = LinuxBrokerServicePolicy{ExecStart: fixtureBrokerBinary, SHA256: hex.EncodeToString(digest[:]), ConfigSHA256: hex.EncodeToString(configDigest[:])}
}

func fixtureBrokerRuntime(req OperatorPreviewRequest) worker.LinuxBrokerPolicy {
	return worker.LinuxBrokerPolicy{Version: worker.LinuxBrokerPolicyVersion, Socket: req.SocketAccess.Path,
		BrokerUID: uint32(req.Principals.Broker.UID), ControllerUID: uint32(req.Principals.Controller.UID),
		SocketGID: uint32(req.SocketAccess.GID)}
}

func TestLinuxBrokerUnitStaticInspectionDoesNotAttestEffectiveService(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	binary := []byte("synthetic executable bytes")
	fixtureBrokerPolicy(&req, binary)
	probe := fixtureBrokerUnitProbe(req, fixtureServiceContents(req), binary)
	first, err := buildLinuxPlanWithProbe(req, probe)
	if err != nil {
		t.Fatal(err)
	}
	second, err := buildLinuxPlanWithProbe(req, probe)
	if err != nil || !reflect.DeepEqual(first, second) {
		t.Fatalf("non-deterministic unit inspection: %v", err)
	}
	if !first.Unit.Present || !first.Unit.MetadataVerified || !first.Unit.ContentVerified || !first.Unit.BinaryVerified ||
		!first.Unit.PolicyOriginVerified || first.Unit.PolicyPath != linuxBrokerPolicyPath ||
		first.Unit.EffectiveVerified || first.Unit.VerificationBlocker != "effective_systemd_manager_configuration_unverified" ||
		first.Unit.ExpectedBinarySHA256 != req.BrokerService.SHA256 ||
		!reflect.DeepEqual(first.Unit.RequiredDirectives, linuxUnitRequirements(req)) ||
		first.ExecutionSupported || !first.OperatorApprovalRequired {
		t.Fatalf("incorrect static-only attestation: %+v", first)
	}
	req.BrokerService = LinuxBrokerServicePolicy{}
	withoutPolicy, err := buildLinuxPlanWithProbe(req, probe)
	if err != nil || withoutPolicy.Unit.ContentVerified || withoutPolicy.Unit.BinaryVerified ||
		withoutPolicy.Unit.VerificationBlocker != "trusted_operator_executable_policy_required" {
		t.Fatalf("untrusted policy was attested: %+v %v", withoutPolicy, err)
	}
	req = operatorPreviewFixture()
	fixtureBrokerPolicy(&req, binary)
	probe = fixtureBrokerUnitProbe(req, fixtureServiceContents(req), binary)
	original := probe.lstat
	probe.lstat = func(path string) (os.FileInfo, error) {
		if path == linuxBrokerPolicyPath {
			return nil, os.ErrNotExist
		}
		return original(path)
	}
	withoutSource, err := buildLinuxPlanWithProbe(req, probe)
	if err != nil || withoutSource.Unit.PolicyOriginVerified || withoutSource.Unit.ContentVerified ||
		withoutSource.Unit.VerificationBlocker != "root_owned_operator_policy_missing" {
		t.Fatalf("missing trusted policy was attested: %+v %v", withoutSource, err)
	}
}

func TestLinuxBrokerUnitRejectsMalformedUnitAndUnsafeExecutable(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	binary := []byte("synthetic executable bytes")
	for _, tc := range []struct {
		name string
		edit func(*OperatorPreviewRequest, *[]byte, *[]byte, *linuxProvisionProbe)
	}{
		{"wrong_user", func(r *OperatorPreviewRequest, unit, _ *[]byte, _ *linuxProvisionProbe) {
			*unit = []byte(strings.Replace(string(*unit), "User="+r.Principals.Broker.Account, "User=root", 1))
		}},
		{"wrong_group", func(r *OperatorPreviewRequest, unit, _ *[]byte, _ *linuxProvisionProbe) {
			*unit = []byte(strings.Replace(string(*unit), "Group="+r.Principals.Broker.Account, "Group=root", 1))
		}},
		{"wrong_exec", func(r *OperatorPreviewRequest, unit, _ *[]byte, _ *linuxProvisionProbe) {
			*unit = []byte(strings.Replace(string(*unit), "ExecStart="+fixtureBrokerBinary, "ExecStart=/bin/sh -c evil", 1))
		}},
		{"weaken_hardening", func(r *OperatorPreviewRequest, unit, _ *[]byte, _ *linuxProvisionProbe) {
			*unit = []byte(strings.Replace(string(*unit), "NoNewPrivileges=yes", "NoNewPrivileges=no", 1))
		}},
		{"missing_hardening", func(r *OperatorPreviewRequest, unit, _ *[]byte, _ *linuxProvisionProbe) {
			*unit = []byte(strings.Replace(string(*unit), "PrivateDevices=yes\n", "", 1))
		}},
		{"writable_home", func(r *OperatorPreviewRequest, unit, _ *[]byte, _ *linuxProvisionProbe) {
			*unit = []byte(strings.Replace(string(*unit), "ProtectHome=yes", "ProtectHome=no", 1))
		}},
		{"added_capability", func(r *OperatorPreviewRequest, unit, _ *[]byte, _ *linuxProvisionProbe) {
			*unit = []byte(strings.Replace(string(*unit), "CapabilityBoundingSet=", "CapabilityBoundingSet=CAP_SYS_ADMIN", 1))
		}},
		{"added_env", func(r *OperatorPreviewRequest, unit, _ *[]byte, _ *linuxProvisionProbe) {
			*unit = append(*unit, []byte("\n[Service]\nEnvironment=LD_PRELOAD=/tmp/lib.so\n")...)
		}},
		{"added_exec_start_pre", func(r *OperatorPreviewRequest, unit, _ *[]byte, _ *linuxProvisionProbe) {
			*unit = append(*unit, []byte("\n[Service]\nExecStartPre=/bin/true\n")...)
		}},
		{"duplicate_override", func(r *OperatorPreviewRequest, unit, _ *[]byte, _ *linuxProvisionProbe) {
			*unit = append(*unit, []byte("\n[Service]\nUser=root\n")...)
		}},
		{"continuation", func(r *OperatorPreviewRequest, unit, _ *[]byte, _ *linuxProvisionProbe) {
			*unit = append(*unit, []byte("\n[Service]\\\nUser=root\n")...)
		}},
		{"binary_digest_mismatch", func(_ *OperatorPreviewRequest, _, bin *[]byte, _ *linuxProvisionProbe) {
			*bin = []byte("tampered synthetic executable")
		}},
		{"policy_file_writable", func(_ *OperatorPreviewRequest, _, _ *[]byte, p *linuxProvisionProbe) {
			original := p.lstat
			p.lstat = func(path string) (os.FileInfo, error) {
				if path == linuxBrokerPolicyPath {
					return provisioningFileInfo{mode: 0666, link: 1}, nil
				}
				return original(path)
			}
		}},
		{"binary_parent_writable", func(_ *OperatorPreviewRequest, _, _ *[]byte, p *linuxProvisionProbe) {
			original := p.lstat
			p.lstat = func(path string) (os.FileInfo, error) {
				if path == "/usr/local/libexec" {
					return provisioningFileInfo{mode: os.ModeDir | 0777, link: 1}, nil
				}
				return original(path)
			}
		}},
		{"binary_is_symlink", func(_ *OperatorPreviewRequest, _, _ *[]byte, p *linuxProvisionProbe) {
			original := p.lstat
			p.lstat = func(path string) (os.FileInfo, error) {
				if path == fixtureBrokerBinary {
					return provisioningFileInfo{mode: os.ModeSymlink | 0777, link: 1}, nil
				}
				return original(path)
			}
		}},
		{"untrusted_executable_path", func(r *OperatorPreviewRequest, _, _ *[]byte, _ *linuxProvisionProbe) {
			r.BrokerService.ExecStart = "/home/fictional-operator/.cm/credentialbroker"
		}},
		{"unsafe_systemd_path_expansion", func(r *OperatorPreviewRequest, _, _ *[]byte, _ *linuxProvisionProbe) {
			r.Runtime.Broker += "/%i"
		}},
		{"unsafe_systemd_path_whitespace", func(r *OperatorPreviewRequest, _, _ *[]byte, _ *linuxProvisionProbe) {
			r.Storage.StorageRoot += "/bad path"
		}},
		{"bad_digest", func(r *OperatorPreviewRequest, _, _ *[]byte, _ *linuxProvisionProbe) {
			r.BrokerService.SHA256 = strings.Repeat("z", 64)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := operatorPreviewFixture()
			fixtureBrokerPolicy(&req, binary)
			initialPolicy := req.BrokerService
			unit := fixtureServiceContents(req)
			actualBinary := append([]byte(nil), binary...)
			probe := fixtureBrokerUnitProbe(req, unit, actualBinary)
			tc.edit(&req, &unit, &actualBinary, &probe)
			probe.readFile = func(path string, _ int64) ([]byte, error) {
				if path == linuxBrokerPolicyPath {
					return []byte("exec_start=" + initialPolicy.ExecStart + "\nsha256=" + initialPolicy.SHA256 + "\n"), nil
				}
				if path == linuxBrokerServiceUnit {
					return unit, nil
				}
				if path == fixtureBrokerBinary {
					return actualBinary, nil
				}
				return nil, os.ErrNotExist
			}
			result, err := buildLinuxPlanWithProbe(req, probe)
			if !errors.Is(err, ErrUnsafePath) || !reflect.DeepEqual(result, LinuxProvisioningPlan{}) {
				t.Fatalf("unsafe service accepted: %+v %v", result.Unit, err)
			}
		})
	}
}

func TestLinuxBrokerUnitRejectsDropInsAndUntrustedOverrideLocations(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	binary := []byte("synthetic executable bytes")
	fixtureBrokerPolicy(&req, binary)
	for _, path := range []string{
		"/etc/systemd/system/codemcp-credential-broker.service.d",
		"/run/systemd/system/codemcp-.service.d",
		"/usr/lib/systemd/system/service.d",
		"/run/systemd/system.control/codemcp-credential-broker.service.d",
		"/run/systemd/generator.early/codemcp-credential-broker.service.d",
	} {
		t.Run(path, func(t *testing.T) {
			probe := fixtureBrokerUnitProbe(req, fixtureServiceContents(req), binary)
			original := probe.lstat
			probe.lstat = func(got string) (os.FileInfo, error) {
				if got == path {
					return provisioningFileInfo{mode: os.ModeDir | 0755, link: 1}, nil
				}
				return original(got)
			}
			probe.readDir = func(got string) ([]os.DirEntry, error) {
				if got == path {
					return []os.DirEntry{fixtureUnitEntry("99-override.conf")}, nil
				}
				return nil, nil
			}
			result, err := buildLinuxPlanWithProbe(req, probe)
			if !errors.Is(err, ErrUnsafePath) || !reflect.DeepEqual(result, LinuxProvisioningPlan{}) {
				t.Fatalf("override accepted: %+v %v", result.Unit, err)
			}
		})
	}
}

func TestLinuxProtectedFileReadRejectsSymlinkAndHardlink(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	root := t.TempDir()
	file := filepath.Join(root, "unit")
	if err := os.WriteFile(file, []byte("fixture-not-a-secret"), 0600); err != nil {
		t.Fatal(err)
	}
	if read, err := linuxReadProtectedFile(file, 32); err != nil || string(read) != "fixture-not-a-secret" {
		t.Fatalf("read failed: %q %v", read, err)
	}
	if _, err := linuxReadProtectedFile(file, 5); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("oversized file accepted: %v", err)
	}
	symlink := filepath.Join(root, "link")
	if err := os.Symlink(file, symlink); err != nil {
		t.Fatal(err)
	}
	if _, err := linuxReadProtectedFile(symlink, 32); err == nil {
		t.Fatal("symlink accepted")
	}
	if err := os.Link(file, filepath.Join(root, "hardlink")); err != nil {
		t.Fatal(err)
	}
	if _, err := linuxReadProtectedFile(file, 32); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("hardlink accepted: %v", err)
	}
}
