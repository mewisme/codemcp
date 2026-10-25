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
		"ExecStart": req.BrokerService.ExecStart, "NoNewPrivileges": "yes",
		"PrivateTmp": "yes", "ReadWritePaths": linuxUnitRequirements(req)["ReadWritePaths"],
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

func TestEffectiveSystemdAttestationProcessGroupProof(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	req := operatorPreviewFixture()
	fixtureBrokerPolicy(&req, []byte("broker"))
	uid := strconv.Itoa(req.Principals.Broker.UID)
	gid := strconv.Itoa(req.Principals.Broker.GID)
	status := "Uid:\t" + strings.Join([]string{uid, uid, uid, uid}, "\t") + "\nGid:\t" + strings.Join([]string{gid, gid, gid, gid}, "\t") + "\nGroups:\t" + gid + "\n"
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
