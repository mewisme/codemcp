//go:build linux

package provision

import (
	"errors"
	"strconv"
	"strings"
	"testing"
)

func effectiveUnitFixture(req OperatorPreviewRequest) string {
	values := map[string]string{
		"Id": "codemcp-credential-broker.service", "LoadState": "loaded",
		"ActiveState": "active", "SubState": "running", "UnitFileState": "enabled",
		"FragmentPath": linuxBrokerServiceUnit, "DropInPaths": "",
		"User": req.Principals.Broker.Account, "Group": req.Principals.Broker.Account,
		"SupplementaryGroups": "", "DynamicUser": "no",
		"Type": "exec", "ExecStart": linuxUnitRequirements(req)["ExecStart"], "NoNewPrivileges": "yes",
		"PrivateTmp": "yes", "ReadWritePaths": linuxUnitRequirements(req)["ReadWritePaths"],
		"PrivateDevices": "yes", "ProtectSystem": "strict", "ProtectHome": "yes",
		"ProtectKernelTunables": "yes", "ProtectKernelModules": "yes", "ProtectControlGroups": "yes",
		"RestrictSUIDSGID": "yes", "LockPersonality": "yes", "CapabilityBoundingSet": "",
		"AmbientCapabilities": "", "UMask": "0077", "RestrictAddressFamilies": "AF_UNIX",
		"SystemCallArchitectures": "native", "RestrictRealtime": "yes",
		"MemoryDenyWriteExecute": "yes", "ProtectProc": "invisible",
		"MainPID": "12345",
	}
	lines := []string{}
	for _, key := range linuxSystemdProperties {
		lines = append(lines, key+"="+values[key])
	}
	return strings.Join(lines, "\n") + "\n"
}

func TestEffectiveSystemdAttestationRejectsAdversarialManagerState(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	binary := []byte("synthetic executable bytes")
	fixtureBrokerPolicy(&req, binary)
	baseline := effectiveUnitFixture(req)
	tests := []struct {
		name, output, blocker string
		err                   error
	}{
		{"valid_but_process_groups_unverified", baseline, "running_process_group_exclusion_unverified", nil},
		{"probe_failed", baseline, "systemd_manager_probe_failed", errors.New("manager offline")},
		{"unit_disabled", strings.Replace(baseline, "UnitFileState=enabled", "UnitFileState=disabled", 1), "systemd_effective_UnitFileState_mismatch", nil},
		{"fragment_changed", strings.Replace(baseline, "FragmentPath="+linuxBrokerServiceUnit, "FragmentPath=/run/systemd/transient/broker.service", 1), "systemd_effective_FragmentPath_mismatch", nil},
		{"dropin", strings.Replace(baseline, "DropInPaths=", "DropInPaths=/etc/systemd/system/broker.service.d/a.conf", 1), "systemd_effective_DropInPaths_mismatch", nil},
		{"wrong_user", strings.Replace(baseline, "User="+req.Principals.Broker.Account, "User=root", 1), "systemd_effective_User_mismatch", nil},
		{"wrong_group", strings.Replace(baseline, "Group="+req.Principals.Broker.Account, "Group=root", 1), "systemd_effective_Group_mismatch", nil},
		{"extra_groups", strings.Replace(baseline, "SupplementaryGroups=", "SupplementaryGroups=wheel", 1), "systemd_effective_SupplementaryGroups_mismatch", nil},
		{"exec_override", strings.Replace(baseline, "ExecStart="+fixtureBrokerBinary, "ExecStart=/bin/sh", 1), "systemd_effective_ExecStart_mismatch", nil},
		{"privilege_relaxed", strings.Replace(baseline, "NoNewPrivileges=yes", "NoNewPrivileges=no", 1), "systemd_effective_NoNewPrivileges_mismatch", nil},
		{"tmp_relaxed", strings.Replace(baseline, "PrivateTmp=yes", "PrivateTmp=no", 1), "systemd_effective_PrivateTmp_mismatch", nil},
		{"rw_extra", strings.Replace(baseline, "ReadWritePaths=", "ReadWritePaths=/etc ", 1), "systemd_effective_ReadWritePaths_mismatch", nil},
		{"inactive", strings.Replace(baseline, "ActiveState=active", "ActiveState=inactive", 1), "systemd_effective_ActiveState_mismatch", nil},
		{"duplicate", baseline + "User=root\n", "systemd_show_duplicate_property", nil},
		{"unknown", baseline + "Environment=LD_PRELOAD=/tmp/x\n", "systemd_show_unknown_property", nil},
		{"missing", strings.Replace(baseline, "PrivateTmp=yes\n", "", 1), "systemd_show_missing_PrivateTmp", nil},
		{"empty", "", "systemd_show_invalid_output", nil},
		{"oversized", strings.Repeat("x", linuxSystemdOutputLimit+1), "systemd_show_invalid_output", nil},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			probe := fixtureBrokerUnitProbe(req, fixtureServiceContents(req), binary)
			probe.systemdShow = func() ([]byte, error) { return []byte(tc.output), tc.err }
			got, err := buildLinuxPlanWithProbe(req, probe)
			if err != nil {
				t.Fatal(err)
			}
			if got.Unit.EffectiveVerified || got.Unit.VerificationBlocker != tc.blocker || !got.ReadOnly || got.ExecutionSupported {
				t.Fatalf("manager attestation incorrectly accepted: %+v", got.Unit)
			}
		})
	}
}

func TestEffectiveSystemdAttestationAbsentProbe(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	binary := []byte("synthetic executable bytes")
	fixtureBrokerPolicy(&req, binary)
	probe := fixtureBrokerUnitProbe(req, fixtureServiceContents(req), binary)
	got, err := buildLinuxPlanWithProbe(req, probe)
	if err != nil || got.Unit.EffectiveVerified || got.Unit.VerificationBlocker != "effective_systemd_manager_configuration_unverified" {
		t.Fatalf("%+v %v", got.Unit, err)
	}
}

func TestEffectiveSystemdAttestationRunningCommandMetadata(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	fixtureBrokerPolicy(&req, []byte("broker"))
	baseline := effectiveUnitFixture(req)
	expected := linuxUnitRequirements(req)["ExecStart"]
	command := "{ path=" + req.BrokerService.ExecStart + " ; argv[]=" + expected +
		" ; ignore_errors=no ; start_time=[Tue 2026-10-27 12:00:00 UTC] ; stop_time=[n/a] ; pid=12345 ; code=(null) ; status=0/0 }"
	for _, tc := range []struct {
		name, command string
		verified      bool
	}{
		{"running", command, true},
		{"running_with_trailing_separator", strings.TrimSuffix(command, " }") + " ; }", true},
		{"extra_argument", strings.Replace(command, " ; ignore_errors=", " --unsafe ; ignore_errors=", 1), false},
		{"extra_command", command + " " + command, false},
		{"unknown_code", strings.Replace(command, "code=(null)", "code=(unknown)", 1), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			output := strings.Replace(baseline, "ExecStart="+expected+"\n", "ExecStart="+tc.command+"\n", 1)
			probe := linuxProvisionProbe{
				systemdShow:   func() ([]byte, error) { return []byte(output), nil },
				processStatus: func(int) ([]byte, error) { return []byte(brokerProcessStatusFixture(req)), nil },
			}
			got := attestLinuxEffectiveUnit(req, probe, LinuxServiceUnit{}, true, []int{req.Principals.Broker.GID})
			if got.EffectiveVerified != tc.verified || !tc.verified && got.VerificationBlocker != "systemd_effective_ExecStart_mismatch" {
				t.Fatalf("unexpected running command attestation: %+v", got)
			}
		})
	}
}

func TestEffectiveSystemdAttestationRejectsRelaxedHardening(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	fixtureBrokerPolicy(&req, []byte("broker"))
	baseline := effectiveUnitFixture(req)
	for _, tc := range []struct{ property, approved, unsafe string }{
		{"Type", "exec", "simple"},
		{"PrivateDevices", "yes", "no"},
		{"ProtectSystem", "strict", "full"},
		{"ProtectHome", "yes", "read-only"},
		{"ProtectKernelTunables", "yes", "no"},
		{"ProtectKernelModules", "yes", "no"},
		{"ProtectControlGroups", "yes", "no"},
		{"RestrictSUIDSGID", "yes", "no"},
		{"LockPersonality", "yes", "no"},
		{"CapabilityBoundingSet", "", "cap_dac_override"},
		{"AmbientCapabilities", "", "cap_sys_admin"},
		{"UMask", "0077", "0022"},
		{"RestrictAddressFamilies", "AF_UNIX", "AF_UNIX AF_INET"},
		{"SystemCallArchitectures", "native", "native x86"},
		{"RestrictRealtime", "yes", "no"},
		{"MemoryDenyWriteExecute", "yes", "no"},
		{"ProtectProc", "invisible", "default"},
	} {
		t.Run(tc.property, func(t *testing.T) {
			for _, missing := range []bool{false, true} {
				line := tc.property + "=" + tc.approved + "\n"
				replacement := tc.property + "=" + tc.unsafe + "\n"
				blocker := "systemd_effective_" + tc.property + "_mismatch"
				if missing {
					replacement = ""
					blocker = "systemd_show_missing_" + tc.property
				}
				if !strings.Contains(baseline, line) {
					t.Fatalf("missing approved baseline %q", line)
				}
				output := strings.Replace(baseline, line, replacement, 1)
				probe := linuxProvisionProbe{systemdShow: func() ([]byte, error) { return []byte(output), nil }}
				got := attestLinuxEffectiveUnit(req, probe, LinuxServiceUnit{EffectiveVerified: true}, true, []int{req.Principals.Broker.GID})
				if got.EffectiveVerified || got.VerificationBlocker != blocker {
					t.Fatalf("relaxed policy accepted (missing=%t): %+v", missing, got)
				}
			}
		})
	}
}

func brokerProcessStatusFixture(req OperatorPreviewRequest) string {
	uid := strconv.Itoa(req.Principals.Broker.UID)
	gid := strconv.Itoa(req.Principals.Broker.GID)
	return "Uid:\t" + strings.Join([]string{uid, uid, uid, uid}, "\t") + "\nGid:\t" + strings.Join([]string{gid, gid, gid, gid}, "\t") + "\nGroups:\t" + gid + "\n" +
		"CapEff:\t0000000000000000\nCapPrm:\t0000000000000000\nCapBnd:\t0000000000000000\nCapAmb:\t0000000000000000\nCapInh:\t0000000000000000\nNoNewPrivs:\t1\n"
}

func TestEffectiveSystemdAttestationProcessGroupProof(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	fixtureBrokerPolicy(&req, []byte("broker"))
	uid := strconv.Itoa(req.Principals.Broker.UID)
	gid := strconv.Itoa(req.Principals.Broker.GID)
	status := brokerProcessStatusFixture(req)
	for _, tc := range []struct{ name, status, blocker string }{
		{"valid", status, ""},
		{"worker_group", status + "Groups: " + strconv.Itoa(req.Principals.Worker.GID) + "\n", "running_process_credentials_mismatch"},
		{"root_uid", strings.Replace(status, "Uid:\t"+uid, "Uid:\t0", 1), "running_process_credentials_mismatch"},
		{"missing_groups", strings.Replace(status, "Groups:\t"+gid+"\n", "", 1), "running_process_credentials_mismatch"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			probe := linuxProvisionProbe{
				systemdShow: func() ([]byte, error) { return []byte(effectiveUnitFixture(req)), nil },
				processStatus: func(pid int) ([]byte, error) {
					if pid != 12345 {
						t.Fatalf("unexpected pid %d", pid)
					}
					return []byte(tc.status), nil
				},
			}
			got := attestLinuxEffectiveUnit(req, probe, LinuxServiceUnit{}, true, []int{req.Principals.Broker.GID})
			if got.EffectiveVerified != (tc.blocker == "") || got.VerificationBlocker != tc.blocker {
				t.Fatalf("unexpected process credential proof: %+v", got)
			}
		})
	}
}

func TestEffectiveSystemdAttestationRejectsProcessPrivileges(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	fixtureBrokerPolicy(&req, []byte("broker"))
	status := brokerProcessStatusFixture(req)
	cases := map[string]string{
		"new_privileges_allowed":      strings.Replace(status, "NoNewPrivs:\t1", "NoNewPrivs:\t0", 1),
		"missing_no_new_privileges":   strings.Replace(status, "NoNewPrivs:\t1\n", "", 1),
		"duplicate_no_new_privileges": status + "NoNewPrivs:\t1\n",
		"nul":                         status + "\x00", "carriage_return": status + "\r",
	}
	for _, field := range []string{"CapEff", "CapPrm", "CapBnd", "CapAmb", "CapInh"} {
		line := field + ":\t0000000000000000\n"
		cases[field+"_granted"] = strings.Replace(status, line, field+":\t0000000000000001\n", 1)
		cases[field+"_missing"] = strings.Replace(status, line, "", 1)
		cases[field+"_duplicate"] = status + line
		cases[field+"_malformed"] = strings.Replace(status, line, field+":\t0x0\n", 1)
	}
	for name, raw := range cases {
		t.Run(name, func(t *testing.T) {
			probe := linuxProvisionProbe{
				systemdShow:   func() ([]byte, error) { return []byte(effectiveUnitFixture(req)), nil },
				processStatus: func(int) ([]byte, error) { return []byte(raw), nil },
			}
			got := attestLinuxEffectiveUnit(req, probe, LinuxServiceUnit{}, true, []int{req.Principals.Broker.GID})
			if got.EffectiveVerified || got.VerificationBlocker != "running_process_privileges_unverified" {
				t.Fatalf("privileged process accepted: %+v", got)
			}
		})
	}
}

func TestEffectiveSystemdAttestationRechecksManagerAfterProcessProbe(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	fixtureBrokerPolicy(&req, []byte("broker"))
	baseline := effectiveUnitFixture(req)
	for _, tc := range []struct {
		name, final, blocker string
		err                  error
	}{
		{"stable", baseline, "", nil},
		{"pid_changed", strings.Replace(baseline, "MainPID=12345", "MainPID=12346", 1), "systemd_manager_state_changed", nil},
		{"hardening_changed", strings.Replace(baseline, "ProtectSystem=strict", "ProtectSystem=no", 1), "systemd_manager_state_changed", nil},
		{"malformed", baseline + "MainPID=12345\n", "systemd_manager_state_changed", nil},
		{"offline", "", "systemd_manager_probe_failed", errors.New("offline")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			processProbed := false
			probe := linuxProvisionProbe{
				systemdShow: func() ([]byte, error) {
					if processProbed {
						return []byte(tc.final), tc.err
					}
					return []byte(baseline), nil
				},
				processStatus: func(int) ([]byte, error) {
					processProbed = true
					return []byte(brokerProcessStatusFixture(req)), nil
				},
			}
			got := attestLinuxEffectiveUnit(req, probe, LinuxServiceUnit{}, true, []int{req.Principals.Broker.GID})
			if !processProbed || got.EffectiveVerified != (tc.blocker == "") || got.VerificationBlocker != tc.blocker {
				t.Fatalf("unstable manager state accepted: %+v", got)
			}
		})
	}
}
