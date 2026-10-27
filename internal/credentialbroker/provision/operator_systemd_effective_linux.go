//go:build linux

package provision

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"maps"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type limitedSystemdWriter struct{ bytes.Buffer }

func (w *limitedSystemdWriter) Write(p []byte) (int, error) {
	if w.Len()+len(p) > linuxSystemdOutputLimit {
		return 0, fmt.Errorf("systemd output too large")
	}
	return w.Buffer.Write(p)
}

const linuxSystemdOutputLimit = 16384

var linuxSystemdProperties = []string{
	"Id", "LoadState", "ActiveState", "SubState", "UnitFileState", "FragmentPath",
	"DropInPaths", "User", "Group", "SupplementaryGroups", "DynamicUser",
	"Type", "ExecStart", "NoNewPrivileges", "PrivateTmp", "PrivateDevices",
	"ProtectSystem", "ProtectHome", "ProtectKernelTunables", "ProtectKernelModules",
	"ProtectControlGroups", "RestrictSUIDSGID", "LockPersonality",
	"CapabilityBoundingSet", "AmbientCapabilities", "UMask", "ReadWritePaths",
	"RestrictAddressFamilies", "SystemCallArchitectures", "RestrictRealtime",
	"MemoryDenyWriteExecute", "ProtectProc",
	"MainPID",
}

func linuxProcessStatus(pid int) ([]byte, error) {
	if pid <= 1 {
		return nil, fmt.Errorf("invalid systemd main pid")
	}
	path := "/proc/" + strconv.Itoa(pid) + "/status"
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var output limitedSystemdWriter
	_, err = io.Copy(&output, io.LimitReader(f, linuxSystemdOutputLimit+1))
	if err != nil {
		return nil, err
	}
	return output.Bytes(), nil
}

func linuxSystemdShow() ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	args := []string{"--system", "show", "--no-pager", "--no-legend"}
	for _, property := range linuxSystemdProperties {
		args = append(args, "--property="+property)
	}
	args = append(args, "codemcp-credential-broker.service")
	cmd := exec.CommandContext(ctx, "/usr/bin/systemctl", args...)
	var output limitedSystemdWriter
	cmd.Stdout = &output
	err := cmd.Run()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return nil, err
	}
	return output.Bytes(), nil
}

func parseLinuxSystemdShow(data []byte) (map[string]string, string) {
	if len(data) == 0 || len(data) > linuxSystemdOutputLimit || strings.ContainsAny(string(data), "\x00\r") {
		return nil, "systemd_show_invalid_output"
	}
	allowed := map[string]bool{}
	for _, k := range linuxSystemdProperties {
		allowed[k] = true
	}
	properties := map[string]string{}
	for _, line := range strings.Split(strings.TrimSuffix(string(data), "\n"), "\n") {
		key, value, ok := strings.Cut(line, "=")
		if !ok || !allowed[key] {
			return nil, "systemd_show_unknown_property"
		}
		if _, duplicate := properties[key]; duplicate {
			return nil, "systemd_show_duplicate_property"
		}
		properties[key] = value
	}
	for _, key := range linuxSystemdProperties {
		if _, ok := properties[key]; !ok {
			return nil, "systemd_show_missing_" + key
		}
	}
	return properties, ""
}

func attestLinuxEffectiveUnit(req OperatorPreviewRequest, probe linuxProvisionProbe, unit LinuxServiceUnit, brokerPresent bool, brokerGroups []int) LinuxServiceUnit {
	unit.EffectiveVerified = false
	if probe.systemdShow == nil {
		return unit
	}
	raw, err := probe.systemdShow()
	if err != nil {
		unit.VerificationBlocker = "systemd_manager_probe_failed"
		return unit
	}
	p, blocker := parseLinuxSystemdShow(raw)
	if blocker != "" {
		unit.VerificationBlocker = blocker
		return unit
	}
	exact := linuxUnitRequirementsWithPolicy(req, unit.runtimePolicy)
	for key, value := range map[string]string{
		"Id":        "codemcp-credential-broker.service",
		"LoadState": "loaded", "ActiveState": "active", "SubState": "running",
		"UnitFileState": "enabled", "FragmentPath": linuxBrokerServiceUnit,
		"DropInPaths": "", "User": req.Principals.Broker.Account,
		"Group": req.Principals.Broker.Account, "SupplementaryGroups": "",
		"DynamicUser": "no",
	} {
		exact[key] = value
	}
	for _, key := range linuxSystemdProperties {
		if key == "MainPID" {
			continue
		}
		expected, declared := exact[key]
		matches := declared && p[key] == expected
		switch key {
		case "ExecStart":
			matches = systemdExecMatches(p[key], req.BrokerService.ExecStart, expected)
		case "ReadWritePaths":
			matches = systemdPathListMatches(p[key], expected)
		case "RestrictAddressFamilies", "SystemCallArchitectures":
			matches = systemdWordsMatch(p[key], expected)
		}
		if !matches {
			unit.VerificationBlocker = "systemd_effective_" + key + "_mismatch"
			return unit
		}
	}
	if !brokerPresent || len(brokerGroups) == 0 {
		unit.VerificationBlocker = "broker_group_exclusion_unverified"
		return unit
	}
	for _, gid := range brokerGroups {
		if gid == 0 || gid == req.Principals.Controller.GID || gid == req.Principals.Worker.GID ||
			(req.SocketAccess != nil && gid == req.SocketAccess.GID) {
			unit.VerificationBlocker = "broker_group_exclusion_unverified"
			return unit
		}
	}
	if probe.processStatus == nil {
		unit.VerificationBlocker = "running_process_group_exclusion_unverified"
		return unit
	}
	pid, err := strconv.Atoi(p["MainPID"])
	if err != nil || pid <= 1 {
		unit.VerificationBlocker = "systemd_main_pid_unverified"
		return unit
	}
	status, err := probe.processStatus(pid)
	if err != nil || len(status) == 0 || len(status) > linuxSystemdOutputLimit {
		unit.VerificationBlocker = "running_process_status_unavailable"
		return unit
	}
	uid, gid, groups, ok := parseLinuxProcessCredentials(status)
	if !ok || uid != req.Principals.Broker.UID || gid != req.Principals.Broker.GID {
		unit.VerificationBlocker = "running_process_credentials_mismatch"
		return unit
	}
	for _, group := range groups {
		if group == 0 || group == req.Principals.Controller.GID || group == req.Principals.Worker.GID ||
			(req.SocketAccess != nil && group == req.SocketAccess.GID) {
			unit.VerificationBlocker = "running_process_group_exclusion_unverified"
			return unit
		}
	}
	if !unprivilegedBrokerProcess(status) {
		unit.VerificationBlocker = "running_process_privileges_unverified"
		return unit
	}
	raw, err = probe.systemdShow()
	if err != nil {
		unit.VerificationBlocker = "systemd_manager_probe_failed"
		return unit
	}
	current, blocker := parseLinuxSystemdShow(raw)
	if blocker != "" || !maps.Equal(p, current) {
		unit.VerificationBlocker = "systemd_manager_state_changed"
		return unit
	}
	unit.EffectiveVerified = true
	unit.VerificationBlocker = ""
	return unit
}

func unprivilegedBrokerProcess(raw []byte) bool {
	if len(raw) == 0 || len(raw) > linuxSystemdOutputLimit || bytes.ContainsAny(raw, "\x00\r") {
		return false
	}
	fields := map[string]string{}
	for _, line := range strings.Split(string(raw), "\n") {
		key, value, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		switch key {
		case "CapEff", "CapPrm", "CapBnd", "CapAmb", "CapInh", "NoNewPrivs":
			if _, duplicate := fields[key]; duplicate {
				return false
			}
			fields[key] = strings.TrimSpace(value)
		}
	}
	if len(fields) != 6 || fields["NoNewPrivs"] != "1" {
		return false
	}
	for _, key := range []string{"CapEff", "CapPrm", "CapBnd", "CapAmb", "CapInh"} {
		if fields[key] != "0000000000000000" {
			return false
		}
	}
	return true
}

func parseLinuxProcessCredentials(raw []byte) (int, int, []int, bool) {
	values := map[string]string{}
	for _, line := range strings.Split(string(raw), "\n") {
		key, value, ok := strings.Cut(line, ":")
		if ok && (key == "Uid" || key == "Gid" || key == "Groups") {
			if _, exists := values[key]; exists {
				return 0, 0, nil, false
			}
			values[key] = strings.TrimSpace(value)
		}
	}
	ids := make([]int, 2)
	for i, key := range []string{"Uid", "Gid"} {
		parts := strings.Fields(values[key])
		if len(parts) != 4 {
			return 0, 0, nil, false
		}
		for _, part := range parts {
			n, err := strconv.Atoi(part)
			if err != nil || n <= 0 {
				return 0, 0, nil, false
			}
			if part == parts[0] {
				ids[i] = n
			}
			if n != ids[i] {
				return 0, 0, nil, false
			}
		}
	}
	if _, exists := values["Groups"]; !exists {
		return 0, 0, nil, false
	}
	groups := []int{}
	for _, part := range strings.Fields(values["Groups"]) {
		n, err := strconv.Atoi(part)
		if err != nil || n <= 0 {
			return 0, 0, nil, false
		}
		groups = append(groups, n)
	}
	return ids[0], ids[1], groups, true
}

func systemdExecMatches(value, executable, command string) bool {
	base := "{ path=" + executable + " ; argv[]=" + command + " ; ignore_errors=no ; "
	return value == command || value == base+"}" || regexp.MustCompile("^"+regexp.QuoteMeta(base)+
		`start_time=[^;]* ; stop_time=[^;]* ; pid=[0-9]+ ; code=(?:[a-z0-9]+|\(null\)) ; status=[0-9]+(?:/[A-Za-z0-9_-]+)?(?: ;)? }$`).MatchString(value)
}

func systemdWordsMatch(value, expected string) bool {
	actual, required := strings.Fields(value), strings.Fields(expected)
	if len(actual) != len(required) {
		return false
	}
	seen := make(map[string]bool, len(required))
	for _, word := range required {
		seen[word] = true
	}
	for _, word := range actual {
		if !seen[word] {
			return false
		}
		delete(seen, word)
	}
	return len(seen) == 0
}
