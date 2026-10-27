//go:build linux

package provision

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unicode/utf8"

	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

const (
	linuxUnitMaximumBytes   = 64 << 10
	linuxBinaryMaximumBytes = 128 << 20
	linuxBrokerPolicyPath   = "/etc/codemcp/credential-broker.policy"
)

var linuxSystemdUnitRoots = []string{
	"/etc/systemd/system",
	"/run/systemd/system",
	"/usr/local/lib/systemd/system",
	"/usr/lib/systemd/system",
	"/lib/systemd/system",
	"/etc/systemd/system.control",
	"/run/systemd/system.control",
	"/run/systemd/generator",
	"/run/systemd/generator.early",
	"/run/systemd/generator.late",
	"/run/systemd/transient",
}

func linuxReadProtectedFile(path string, maximum int64) ([]byte, error) {
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), path)
	defer file.Close()
	var before, after syscall.Stat_t
	if err := syscall.Fstat(fd, &before); err != nil {
		return nil, err
	}
	if before.Mode&syscall.S_IFMT != syscall.S_IFREG || before.Nlink != 1 || before.Size > maximum {
		return nil, ErrUnsafePath
	}
	content, err := io.ReadAll(io.LimitReader(file, maximum+1))
	if err != nil {
		return nil, err
	}
	if int64(len(content)) > maximum {
		return nil, ErrUnsafePath
	}
	if err := syscall.Fstat(fd, &after); err != nil {
		return nil, err
	}
	pathInfo, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	current, ok := pathInfo.Sys().(*syscall.Stat_t)
	if !ok || before.Dev != after.Dev || before.Ino != after.Ino ||
		before.Size != after.Size || before.Mtim != after.Mtim ||
		before.Dev != current.Dev || before.Ino != current.Ino {
		return nil, ErrUnsafePath
	}
	return content, nil
}

func linuxOwnedPath(path string, lstat func(string) (os.FileInfo, error), executable bool) error {
	return linuxOwnedPathOfType(path, lstat, executable, false)
}

func linuxOwnedPathOfType(path string, lstat func(string) (os.FileInfo, error), executable, directory bool) error {
	if !canonicalOperatorPath(path) || path == "/" {
		return ErrUnsafePath
	}
	parts := strings.Split(strings.TrimPrefix(path, "/"), "/")
	current := "/"
	for i := -1; i < len(parts); i++ {
		if i >= 0 {
			current = filepath.Join(current, parts[i])
		}
		info, err := lstat(current)
		if err != nil {
			return errors.Join(ErrUnsafePath, err)
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || stat.Uid != 0 || stat.Gid != 0 ||
			info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 ||
			info.Mode().Perm()&0022 != 0 {
			return fmt.Errorf("%w: untrusted systemd path %q", ErrUnsafePath, current)
		}
		last := i == len(parts)-1
		if !last && !info.IsDir() {
			return fmt.Errorf("%w: non-directory ancestor %q", ErrUnsafePath, current)
		}
		if last && ((directory && !info.IsDir()) ||
			(!directory && (!info.Mode().IsRegular() || stat.Nlink != 1 ||
				(executable && info.Mode().Perm()&0005 != 0005)))) {
			return fmt.Errorf("%w: invalid service source %q", ErrUnsafePath, current)
		}
	}
	return nil
}

func linuxUnitRequirements(req OperatorPreviewRequest) map[string]string {
	return linuxUnitRequirementsWithPolicy(req, nil)
}

func linuxUnitRequirementsWithPolicy(req OperatorPreviewRequest, policy *worker.LinuxBrokerPolicy) map[string]string {
	readWritePaths := req.Runtime.Broker + " " + req.Storage.StorageRoot
	if req.SocketAccess != nil {
		readWritePaths += " " + filepath.Dir(req.SocketAccess.Path)
	}
	if policy != nil && policy.Worker != nil {
		readWritePaths += " " + policy.Worker.NonceDir + " " + policy.Worker.Config.LeaseDir
	}
	command := req.BrokerService.ExecStart
	if req.BrokerService.ConfigSHA256 != "" {
		command += " --service-policy=" + worker.LinuxBrokerPolicyPath
	}
	return map[string]string{
		"Type":                    "exec",
		"User":                    req.Principals.Broker.Account,
		"Group":                   req.Principals.Broker.Account,
		"ExecStart":               command,
		"NoNewPrivileges":         "yes",
		"PrivateTmp":              "yes",
		"PrivateDevices":          "yes",
		"ProtectSystem":           "strict",
		"ProtectHome":             "yes",
		"ProtectKernelTunables":   "yes",
		"ProtectKernelModules":    "yes",
		"ProtectControlGroups":    "yes",
		"RestrictSUIDSGID":        "yes",
		"LockPersonality":         "yes",
		"CapabilityBoundingSet":   "",
		"AmbientCapabilities":     "",
		"UMask":                   "0077",
		"ReadWritePaths":          readWritePaths,
		"RestrictAddressFamilies": "AF_UNIX",
		"SystemCallArchitectures": "native",
		"RestrictRealtime":        "yes",
		"MemoryDenyWriteExecute":  "yes",
		"ProtectProc":             "invisible",
	}
}

func safeSystemdPath(path string) bool {
	if !canonicalOperatorPath(path) {
		return false
	}
	for _, c := range path {
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') || strings.ContainsRune("/-_.+", c)) {
			return false
		}
	}
	return true
}

func validateLinuxUnitContentsWithPolicy(raw []byte, req OperatorPreviewRequest, policy *worker.LinuxBrokerPolicy) error {
	if len(raw) == 0 || len(raw) > linuxUnitMaximumBytes || !utf8.Valid(raw) ||
		strings.ContainsAny(string(raw), "\x00\r\\") {
		return ErrUnsafePath
	}
	expected := linuxUnitRequirementsWithPolicy(req, policy)
	allowed := map[string]map[string]bool{
		"Unit":    {"Description": true, "After": true, "Wants": true},
		"Service": {},
		"Install": {"WantedBy": true},
	}
	for key := range expected {
		allowed["Service"][key] = true
	}
	seen := map[string]bool{}
	section := ""
	for _, rawLine := range strings.Split(string(raw), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			section = strings.TrimSuffix(strings.TrimPrefix(line, "["), "]")
			if _, ok := allowed[section]; !ok {
				return ErrUnsafePath
			}
			continue
		}
		key, value, ok := strings.Cut(line, "=")
		if !ok || key != strings.TrimSpace(key) || !allowed[section][key] ||
			seen[section+"."+key] || strings.ContainsAny(value, "\x00") {
			return ErrUnsafePath
		}
		seen[section+"."+key] = true
		if section == "Service" && value != expected[key] {
			return fmt.Errorf("%w: systemd directive %q does not match operator policy", ErrUnsafePath, key)
		}
		if section == "Install" && value != "multi-user.target" {
			return ErrUnsafePath
		}
	}
	for key := range expected {
		if !seen["Service."+key] {
			return fmt.Errorf("%w: required systemd directive %q is missing", ErrUnsafePath, key)
		}
	}
	return nil
}

func inspectLinuxBrokerUnitSources(req OperatorPreviewRequest, probe linuxProvisionProbe) (LinuxServiceUnit, error) {
	if !safeSystemdPath(req.Runtime.Broker) || !safeSystemdPath(req.Storage.StorageRoot) {
		return LinuxServiceUnit{}, ErrUnsafePath
	}
	if req.SocketAccess != nil && !safeSystemdPath(req.SocketAccess.Path) {
		return LinuxServiceUnit{}, ErrUnsafePath
	}
	policy := req.BrokerService
	if policy.ConfigSHA256 != "" && (len(policy.ConfigSHA256) != 64 ||
		strings.Trim(policy.ConfigSHA256, "0123456789abcdef") != "" || req.SocketAccess == nil) {
		return LinuxServiceUnit{}, ErrUnsafePath
	}
	if policy != (LinuxBrokerServicePolicy{}) {
		if !safeSystemdPath(policy.ExecStart) || policy.ExecStart == "/" ||
			pathsOverlap(policy.ExecStart, req.Storage.StorageRoot) ||
			pathsOverlap(policy.ExecStart, req.Runtime.Broker) ||
			pathsOverlap(policy.ExecStart, req.Runtime.Controller) ||
			pathsOverlap(policy.ExecStart, req.Runtime.Worker) || len(policy.SHA256) != 64 {
			return LinuxServiceUnit{}, ErrUnsafePath
		}
		if req.SocketAccess != nil && pathsOverlap(policy.ExecStart, filepath.Dir(req.SocketAccess.Path)) {
			return LinuxServiceUnit{}, ErrUnsafePath
		}
		for _, root := range req.OperatorConfigRoots {
			if pathsOverlap(root, policy.ExecStart) {
				return LinuxServiceUnit{}, ErrUnsafePath
			}
		}
		for _, digit := range policy.SHA256 {
			if (digit < '0' || digit > '9') && (digit < 'a' || digit > 'f') {
				return LinuxServiceUnit{}, ErrUnsafePath
			}
		}
	}
	unit := LinuxServiceUnit{
		Path: linuxBrokerServiceUnit, VerificationBlocker: "unit_not_present",
		RequiredDirectives: linuxUnitRequirements(req), ExpectedBinarySHA256: req.BrokerService.SHA256,
		PolicyPath:           linuxBrokerPolicyPath,
		ExpectedConfigSHA256: policy.ConfigSHA256,
	}
	present, err := inspectLinuxUnit(probe.lstat)
	if err != nil {
		return LinuxServiceUnit{}, err
	}
	unit.Present, unit.MetadataVerified = present, present
	if probe.readDir == nil {
		unit.VerificationBlocker = "systemd_override_inspection_unavailable"
		return unit, nil
	}
	if err := inspectLinuxUnitDropIns(probe); err != nil {
		return LinuxServiceUnit{}, err
	}
	if !present {
		return unit, nil
	}
	unit.VerificationBlocker = "trusted_operator_executable_policy_required"
	if policy == (LinuxBrokerServicePolicy{}) {
		return unit, nil
	}
	if policy.ConfigSHA256 == "" {
		unit.VerificationBlocker = "trusted_operator_runtime_policy_required"
		return unit, nil
	}
	if probe.readFile == nil {
		return LinuxServiceUnit{}, ErrUnsupported
	}
	policyInfo, err := probe.lstat(linuxBrokerPolicyPath)
	if errors.Is(err, os.ErrNotExist) {
		unit.VerificationBlocker = "root_owned_operator_policy_missing"
		return unit, nil
	}
	if err != nil {
		return LinuxServiceUnit{}, errors.Join(ErrUnsafePath, err)
	}
	if !policyInfo.Mode().IsRegular() || policyInfo.Mode().Perm() != 0644 {
		return LinuxServiceUnit{}, ErrUnsafePath
	}
	if err := linuxOwnedPath(linuxBrokerPolicyPath, probe.lstat, false); err != nil {
		return LinuxServiceUnit{}, err
	}
	policyBytes, err := probe.readFile(linuxBrokerPolicyPath, 4096)
	if err != nil {
		return LinuxServiceUnit{}, errors.Join(ErrUnsafePath, err)
	}
	expectedPolicy := "exec_start=" + policy.ExecStart + "\nsha256=" + policy.SHA256 + "\nconfig_sha256=" + policy.ConfigSHA256 + "\n"
	if string(policyBytes) != expectedPolicy {
		return LinuxServiceUnit{}, fmt.Errorf("%w: root-owned service policy differs from expected broker identity", ErrUnsafePath)
	}
	unit.PolicyOriginVerified = true
	runtimePolicy, err := inspectBrokerRuntimePolicy(req, probe)
	if err != nil {
		return LinuxServiceUnit{}, err
	}
	unit.runtimePolicy = &runtimePolicy
	unit.ConfigVerified = true
	unit.RequiredDirectives = linuxUnitRequirementsWithPolicy(req, &runtimePolicy)
	if err := linuxOwnedPath(linuxBrokerServiceUnit, probe.lstat, false); err != nil {
		return LinuxServiceUnit{}, err
	}
	raw, err := probe.readFile(linuxBrokerServiceUnit, linuxUnitMaximumBytes)
	if err != nil {
		return LinuxServiceUnit{}, errors.Join(ErrUnsafePath, err)
	}
	if err := validateLinuxUnitContentsWithPolicy(raw, req, &runtimePolicy); err != nil {
		return LinuxServiceUnit{}, err
	}
	unit.ContentVerified = true
	if err := linuxOwnedPath(policy.ExecStart, probe.lstat, true); err != nil {
		return LinuxServiceUnit{}, err
	}
	binary, err := probe.readFile(policy.ExecStart, linuxBinaryMaximumBytes)
	if err != nil {
		return LinuxServiceUnit{}, errors.Join(ErrUnsafePath, err)
	}
	digest := sha256.Sum256(binary)
	if hex.EncodeToString(digest[:]) != policy.SHA256 {
		return LinuxServiceUnit{}, fmt.Errorf("%w: service binary differs from operator digest", ErrUnsafePath)
	}
	unit.BinaryVerified = true
	unit.VerificationBlocker = "effective_systemd_manager_configuration_unverified"
	return unit, nil
}

func inspectLinuxUnitDropIns(probe linuxProvisionProbe) error {
	for _, root := range []string{
		"/run/systemd/transient", "/run/systemd/system",
		"/run/systemd/generator.early", "/run/systemd/generator", "/run/systemd/generator.late",
	} {
		path := filepath.Join(root, filepath.Base(linuxBrokerServiceUnit))
		if _, err := probe.lstat(path); err == nil {
			return fmt.Errorf("%w: competing systemd service source %q", ErrUnsafePath, path)
		} else if !errors.Is(err, os.ErrNotExist) {
			return errors.Join(ErrUnsafePath, err)
		}
	}
	dropins := []string{"codemcp-credential-broker.service.d", "codemcp-.service.d", "service.d"}
	for _, base := range linuxSystemdUnitRoots {
		for _, name := range dropins {
			path := filepath.Join(base, name)
			info, err := probe.lstat(path)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				return errors.Join(ErrUnsafePath, err)
			}
			if !info.IsDir() {
				return fmt.Errorf("%w: systemd override directory %q is unsafe", ErrUnsafePath, path)
			}
			if err := linuxOwnedPathDirectory(path, probe.lstat); err != nil {
				return err
			}
			entries, err := probe.readDir(path)
			if err != nil {
				return errors.Join(ErrUnsafePath, err)
			}
			for _, entry := range entries {
				if strings.HasSuffix(entry.Name(), ".conf") {
					return fmt.Errorf("%w: unreviewed systemd override %q", ErrUnsafePath, filepath.Join(path, entry.Name()))
				}
			}
		}
	}
	return nil
}

func linuxOwnedPathDirectory(path string, lstat func(string) (os.FileInfo, error)) error {
	return linuxOwnedPathOfType(path, lstat, false, true)
}
