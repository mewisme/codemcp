//go:build linux

package provision

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

const (
	linuxWorkerHelperUnit       = "/etc/systemd/system/codemcp-worker-helper.service"
	linuxWorkerHelperProvenance = "/etc/codemcp/worker-helper.policy"
	linuxWorkerHelperPolicyFile = "/etc/codemcp/worker-helper/service.json"
)

func helperServiceCommand(p LinuxWorkerHelperPolicy) string {
	return p.ExecStart + " --policy=" + linuxWorkerHelperPolicyFile + " --serve"
}

func helperRequirements(p LinuxWorkerHelperPolicy) map[string]string {
	required := map[string]string{
		"Type": "exec", "User": "root", "Group": "root", "ExecStart": helperServiceCommand(p),
		"NoNewPrivileges": "yes", "PrivateTmp": "yes", "PrivateDevices": "yes",
		"ProtectSystem": "strict", "ProtectHome": "yes", "ProtectKernelTunables": "yes",
		"ProtectKernelModules": "yes", "ProtectControlGroups": "yes",
		"RestrictSUIDSGID": "yes", "LockPersonality": "yes",
		"CapabilityBoundingSet": worker.LinuxHelperCapabilitySet,
		"AmbientCapabilities":   "", "UMask": "0077",
		"ReadWritePaths":          filepath.Dir(p.SocketPath) + " " + p.ReplayDirectory + " " + p.StagingParent,
		"RestrictAddressFamilies": "AF_UNIX", "SystemCallArchitectures": "native",
		"RestrictRealtime": "yes", "MemoryDenyWriteExecute": "yes", "ProtectProc": "invisible",
	}
	if cfg := p.Process; cfg != nil {
		bindings, bindErr := systemdPathList(cfg.WorkspaceRoots)
		writable := []string{filepath.Dir(p.SocketPath), p.ReplayDirectory, p.StagingParent, cfg.StateDirectory, cfg.CgroupRoot}
		writable = append(writable, cfg.WorkspaceRoots...)
		writePaths, writeErr := systemdPathList(writable)
		if bindErr != nil || writeErr != nil {
			return nil
		}
		required["ProtectHome"] = "tmpfs"
		required["ProtectControlGroups"] = "no"
		required["ReadOnlyPaths"] = "/sys/fs/cgroup"
		required["ReadWritePaths"] = writePaths
		required["BindPaths"] = bindings
	}
	return required
}

func validateWorkerHelperPolicy(p LinuxWorkerHelperPolicy, req OperatorPreviewRequest) error {
	if !safeSystemdPath(p.ExecStart) || !(strings.HasPrefix(p.ExecStart, "/usr/bin/") || strings.HasPrefix(p.ExecStart, "/usr/local/bin/") || strings.HasPrefix(p.ExecStart, "/opt/codemcp/bin/")) || len(p.SHA256) != 64 || len(p.ConfigSHA256) != 64 ||
		!safeSystemdPath(p.SocketPath) || len(p.SocketPath) > 100 ||
		!strings.HasPrefix(p.SocketPath, "/run/codemcp/worker-helper/") ||
		filepath.Dir(p.SocketPath) != "/run/codemcp/worker-helper" ||
		p.ReplayDirectory != "/var/lib/codemcp/worker-helper-replay" {
		return ErrUnsafePath
	}
	for _, path := range []string{p.StagingParent, p.LeaseDirectory} {
		if !safeSystemdPath(path) || !strings.HasPrefix(path, "/var/lib/codemcp/") {
			return ErrUnsafePath
		}
	}
	resources := []string{req.Runtime.Broker, req.Runtime.Controller, req.Runtime.Worker, req.Storage.StorageRoot,
		filepath.Dir(p.SocketPath), p.ReplayDirectory, p.StagingParent, p.LeaseDirectory}
	for i, path := range resources {
		for _, other := range resources[i+1:] {
			if pathsOverlap(path, other) {
				return ErrUnsafePath
			}
		}
	}
	for _, ch := range p.SHA256 {
		if ch < '0' || ch > '9' {
			if ch < 'a' || ch > 'f' {
				return ErrUnsafePath
			}
		}
	}
	for _, ch := range p.ConfigSHA256 {
		if !((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f')) {
			return ErrUnsafePath
		}
	}
	protected := []string{req.Runtime.Broker, req.Runtime.Controller, req.Runtime.Worker, req.Storage.StorageRoot,
		req.Storage.KeyPath, req.Storage.DatabasePath, linuxBrokerServiceUnit, linuxBrokerPolicyPath,
		linuxWorkerHelperUnit, linuxWorkerHelperProvenance, linuxWorkerHelperPolicyFile, filepath.Dir(linuxWorkerHelperPolicyFile),
		worker.LinuxBrokerPolicyPath, filepath.Dir(worker.LinuxBrokerPolicyPath),
		p.SocketPath, filepath.Dir(p.SocketPath), p.ReplayDirectory,
		p.StagingParent, p.LeaseDirectory}
	if req.SocketAccess != nil {
		protected = append(protected, req.SocketAccess.Path, filepath.Dir(req.SocketAccess.Path))
	}
	protected = append(protected, req.OperatorConfigRoots...)
	if cfg := p.Process; cfg != nil {
		if cfg.Validate() != nil || !safeSystemdPath(cfg.StateDirectory) || !safeSystemdPath(cfg.CgroupRoot) ||
			!strings.HasPrefix(cfg.StateDirectory, "/var/lib/codemcp/") {
			return ErrUnsafePath
		}
		for _, path := range protected {
			if pathsOverlap(cfg.StateDirectory, path) || pathsOverlap(cfg.CgroupRoot, path) {
				return ErrUnsafePath
			}
			for _, root := range cfg.WorkspaceRoots {
				if !safeSystemdLiteralPath(root) || pathsOverlap(root, path) {
					return ErrUnsafePath
				}
			}
		}
		writable := []string{filepath.Dir(p.SocketPath), p.ReplayDirectory, p.StagingParent, cfg.StateDirectory, cfg.CgroupRoot}
		if _, err := systemdPathList(append(writable, cfg.WorkspaceRoots...)); err != nil {
			return ErrUnsafePath
		}
		protected = append(protected, cfg.StateDirectory, cfg.CgroupRoot)
	}
	for _, path := range protected {
		if pathsOverlap(p.ExecStart, path) {
			return ErrUnsafePath
		}
	}
	for _, root := range req.OperatorConfigRoots {
		if pathsOverlap(root, p.SocketPath) || pathsOverlap(root, p.ReplayDirectory) || pathsOverlap(root, linuxWorkerHelperUnit) || pathsOverlap(root, linuxWorkerHelperProvenance) || pathsOverlap(root, p.StagingParent) || pathsOverlap(root, p.LeaseDirectory) {
			return ErrUnsafePath
		}
	}
	for _, path := range protected[:4] {
		if pathsOverlap(path, p.SocketPath) || pathsOverlap(path, p.ReplayDirectory) {
			return ErrUnsafePath
		}
	}
	if req.SocketAccess != nil && (pathsOverlap(filepath.Dir(req.SocketAccess.Path), filepath.Dir(p.SocketPath)) || pathsOverlap(req.SocketAccess.Path, p.ReplayDirectory)) {
		return ErrUnsafePath
	}
	return nil
}

func inspectHelperDirectory(path string, gid int, mode os.FileMode, probe linuxProvisionProbe) (bool, error) {
	info, err := probe.lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, errors.Join(ErrUnsafePath, err)
	}
	// The final helper socket parent is intentionally group-traversable by
	// the broker; all *ancestors* must remain root-owned and root-grouped.
	if err := linuxOwnedPathDirectory(filepath.Dir(path), probe.lstat); err != nil {
		return false, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.IsDir() || stat.Uid != 0 || int(stat.Gid) != gid || info.Mode().Perm() != mode ||
		info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
		return false, ErrUnsafePath
	}
	return true, nil
}

func inspectLinuxWorkerHelper(p LinuxWorkerHelperPolicy, req OperatorPreviewRequest, probe linuxProvisionProbe) (LinuxWorkerHelperReview, error) {
	if err := validateWorkerHelperPolicy(p, req); err != nil {
		return LinuxWorkerHelperReview{}, err
	}
	r := LinuxWorkerHelperReview{
		Unit: LinuxServiceUnit{Path: linuxWorkerHelperUnit, PolicyPath: linuxWorkerHelperProvenance,
			ExpectedBinarySHA256: p.SHA256, RequiredDirectives: helperRequirements(p),
			ExpectedConfigSHA256: p.ConfigSHA256,
			VerificationBlocker:  "helper_unit_not_present"},
		ExpectedConfigSHA256: p.ConfigSHA256,
		SocketDirectory:      filepath.Dir(p.SocketPath), SocketPath: p.SocketPath, ReplayDirectory: p.ReplayDirectory,
		StagingParent: p.StagingParent, LeaseDirectory: p.LeaseDirectory,
		VerificationBlocker: "helper_unit_not_present",
	}
	var err error
	r.SocketDirectoryVerified, err = inspectHelperDirectory(r.SocketDirectory, req.Principals.Broker.GID, 0710, probe)
	if err != nil {
		return r, err
	}
	r.ReplayDirectoryVerified, err = inspectHelperDirectory(r.ReplayDirectory, 0, 0700, probe)
	if err != nil {
		return r, err
	}
	r.StagingParentVerified, err = inspectWorkerStagingDirectory(p.StagingParent, req, probe)
	if err != nil {
		return r, err
	}
	r.LeaseDirectoryVerified, err = inspectLinuxDirectory(OperatorDirectory{Path: p.LeaseDirectory, Owner: req.Principals.Broker, Mode: "0700"}, probe.lstat)
	if err != nil {
		return r, err
	}
	if cfg := p.Process; cfg != nil {
		r.Process = &LinuxWorkerProcessReview{Config: cfg.Clone()}
		r.Process.StateDirectoryVerified, err = inspectHelperDirectory(cfg.StateDirectory, 0, 0700, probe)
		if err != nil {
			return r, err
		}
		if err := linuxOwnedPathDirectory(cfg.CgroupRoot, probe.lstat); err == nil {
			r.Process.CgroupMetadataVerified = true
		} else if !errors.Is(err, os.ErrNotExist) {
			return r, err
		}
	}
	socketInfo, socketErr := probe.lstat(p.SocketPath)
	if socketErr != nil && !errors.Is(socketErr, os.ErrNotExist) {
		return r, errors.Join(ErrUnsafePath, socketErr)
	}
	if socketErr == nil {
		stat, ok := socketInfo.Sys().(*syscall.Stat_t)
		if !ok || socketInfo.Mode()&os.ModeSocket == 0 || socketInfo.Mode().Perm() != 0660 || stat.Uid != 0 ||
			int(stat.Gid) != req.Principals.Broker.GID || stat.Nlink != 1 {
			return r, ErrUnsafePath
		}
		r.SocketVerified = true
	}
	info, err := probe.lstat(linuxWorkerHelperUnit)
	if errors.Is(err, os.ErrNotExist) {
		return r, nil
	}
	if err != nil {
		return r, errors.Join(ErrUnsafePath, err)
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.Mode().IsRegular() || stat.Uid != 0 || stat.Gid != 0 || stat.Nlink != 1 || info.Mode().Perm() != 0644 {
		return r, ErrUnsafePath
	}
	for _, path := range []string{linuxWorkerHelperUnit, linuxWorkerHelperProvenance, p.ExecStart, linuxWorkerHelperPolicyFile} {
		if err := linuxOwnedPath(path, probe.lstat, path == p.ExecStart); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				r.VerificationBlocker = "helper_source_missing"
				return r, nil
			}
			return r, err
		}
	}
	r.Unit.Present = true
	r.Unit.MetadataVerified = true
	if probe.readFile == nil || probe.readDir == nil {
		r.VerificationBlocker = "helper_source_probe_unavailable"
		return r, nil
	}
	if err := inspectLinuxHelperOverrides(probe); err != nil {
		return r, err
	}
	provenance, err := probe.readFile(linuxWorkerHelperProvenance, 4096)
	if err != nil {
		return r, errors.Join(ErrUnsafePath, err)
	}
	if string(provenance) != "exec_start="+p.ExecStart+"\nsha256="+p.SHA256+"\nconfig_sha256="+p.ConfigSHA256+"\n" {
		return r, ErrUnsafePath
	}
	r.Unit.PolicyOriginVerified = true
	raw, err := probe.readFile(linuxWorkerHelperUnit, linuxUnitMaximumBytes)
	if err != nil {
		return r, errors.Join(ErrUnsafePath, err)
	}
	if err := validateHelperUnitContents(raw, helperRequirements(p)); err != nil {
		return r, err
	}
	r.Unit.ContentVerified = true
	binary, err := probe.readFile(p.ExecStart, linuxBinaryMaximumBytes)
	if err != nil {
		return r, errors.Join(ErrUnsafePath, err)
	}
	digest := sha256.Sum256(binary)
	if hex.EncodeToString(digest[:]) != p.SHA256 {
		return r, ErrUnsafePath
	}
	r.Unit.BinaryVerified = true
	privatePolicy, err := probe.lstat(linuxWorkerHelperPolicyFile)
	if err != nil {
		return r, errors.Join(ErrUnsafePath, err)
	}
	privateParent, err := probe.lstat(filepath.Dir(linuxWorkerHelperPolicyFile))
	if err != nil {
		return r, errors.Join(ErrUnsafePath, err)
	}
	parentStat, parentOK := privateParent.Sys().(*syscall.Stat_t)
	policyStat, policyOK := privatePolicy.Sys().(*syscall.Stat_t)
	if !parentOK || !privateParent.IsDir() || parentStat.Uid != 0 || parentStat.Gid != 0 || privateParent.Mode().Perm() != 0700 ||
		!policyOK || !privatePolicy.Mode().IsRegular() || privatePolicy.Mode().Perm() != 0400 ||
		policyStat.Uid != 0 || policyStat.Gid != 0 || policyStat.Nlink != 1 {
		return r, ErrUnsafePath
	}
	configData, err := probe.readFile(linuxWorkerHelperPolicyFile, 16384)
	if err != nil || len(configData) == 0 || len(configData) > 16384 {
		return r, ErrUnsafePath
	}
	configDigest := sha256.Sum256(configData)
	if hex.EncodeToString(configDigest[:]) != p.ConfigSHA256 {
		return r, ErrUnsafePath
	}
	policy, err := worker.DecodeLinuxHelperPolicy(configData)
	if err != nil || !helperPolicyMatchesProposal(policy, p, req) {
		return r, ErrUnsafePath
	}
	r.ConfigVerified = true
	r.Unit.ConfigVerified = true
	r.VerificationBlocker = "helper_effective_systemd_unverified"
	r.Unit.VerificationBlocker = r.VerificationBlocker
	if !r.SocketDirectoryVerified || !r.ReplayDirectoryVerified || !r.SocketVerified || !r.StagingParentVerified || !r.LeaseDirectoryVerified {
		r.VerificationBlocker = "helper_protected_directories_unverified"
		return r, nil
	}
	if probe.helperSystemdShow == nil || probe.processStatus == nil {
		return r, nil
	}
	show, err := probe.helperSystemdShow()
	if err != nil {
		return r, nil
	}
	props, reason := parseHelperShow(show)
	if reason != "" {
		r.VerificationBlocker = reason
		return r, nil
	}
	expected := map[string]string{"Id": "codemcp-worker-helper.service", "LoadState": "loaded", "ActiveState": "active",
		"SubState": "running", "UnitFileState": "enabled", "FragmentPath": linuxWorkerHelperUnit,
		"DropInPaths": "", "User": "root", "Group": "root", "SupplementaryGroups": "", "DynamicUser": "no",
		"NoNewPrivileges":     "yes",
		"AmbientCapabilities": "",
	}
	for k, v := range expected {
		if props[k] != v {
			r.VerificationBlocker = "helper_systemd_" + k + "_mismatch"
			return r, nil
		}
	}
	if !systemdExecMatches(props["ExecStart"], p.ExecStart, helperServiceCommand(p)) {
		r.VerificationBlocker = "helper_systemd_exec_mismatch"
		return r, nil
	}
	if p.Process == nil && (props["ReadOnlyPaths"] != "" || props["BindPaths"] != "") {
		r.VerificationBlocker = "helper_systemd_ReadOnlyPaths_mismatch"
		return r, nil
	}
	for key, want := range helperRequirements(p) {
		actual := props[key]
		matches := actual == want
		switch key {
		case "ExecStart":
			continue
		case "ReadWritePaths", "ReadOnlyPaths":
			matches = systemdPathListMatches(actual, want)
		case "BindPaths":
			matches = systemdBindPathsMatch(actual, want)
		case "RestrictAddressFamilies", "SystemCallArchitectures":
			matches = systemdWordsMatch(actual, want)
		case "CapabilityBoundingSet":
			matches = systemdWordsMatch(strings.ToUpper(actual), want)
		}
		if !matches {
			r.VerificationBlocker = "helper_systemd_" + key + "_mismatch"
			return r, nil
		}
	}
	pid, err := strconv.Atoi(props["MainPID"])
	if err != nil || pid <= 1 {
		r.VerificationBlocker = "helper_pid_unverified"
		return r, nil
	}
	status, err := probe.processStatus(pid)
	if err != nil {
		r.VerificationBlocker = "helper_process_unavailable"
		return r, nil
	}
	if !rootHelperCredentials(status) {
		r.VerificationBlocker = "helper_process_capabilities_unverified"
		return r, nil
	}
	if r.Process != nil {
		r.Process.EffectiveUnitVerified = true
		r.VerificationBlocker = "helper_process_kernel_authority_unverified"
		if !r.Process.StateDirectoryVerified || !r.Process.CgroupMetadataVerified {
			r.VerificationBlocker = "helper_process_directories_unverified"
		}
		r.Unit.VerificationBlocker = r.VerificationBlocker
		return r, nil
	}
	r.EffectiveVerified = true
	r.Unit.EffectiveVerified = true
	r.VerificationBlocker = ""
	r.Unit.VerificationBlocker = ""
	return r, nil
}

func helperPolicyMatchesProposal(policy worker.LinuxHelperPolicy, p LinuxWorkerHelperPolicy, req OperatorPreviewRequest) bool {
	cfg := policy.Config
	processMatches := policy.Process == nil && p.Process == nil ||
		policy.Process != nil && p.Process != nil && policy.Process.Equal(*p.Process)
	return uint64(cfg.BrokerUID) == uint64(req.Principals.Broker.UID) && uint64(cfg.BrokerGID) == uint64(req.Principals.Broker.GID) &&
		uint64(cfg.ControllerUID) == uint64(req.Principals.Controller.UID) && uint64(cfg.ControllerGID) == uint64(req.Principals.Controller.GID) &&
		cfg.StagingParent == p.StagingParent && cfg.LeaseDir == p.LeaseDirectory &&
		policy.Socket == p.SocketPath && policy.NonceDir == p.ReplayDirectory && slices.Equal(cfg.OperatorConfigRoots, req.OperatorConfigRoots) && processMatches
}

func inspectWorkerStagingDirectory(path string, req OperatorPreviewRequest, probe linuxProvisionProbe) (bool, error) {
	info, err := probe.lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil || linuxOwnedPathDirectory(filepath.Dir(path), probe.lstat) != nil {
		return false, ErrUnsafePath
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.IsDir() || stat.Uid != uint32(req.Principals.Controller.UID) || stat.Gid != uint32(req.Principals.Broker.GID) ||
		info.Mode().Perm() != 0711 || info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
		return false, ErrUnsafePath
	}
	return true, nil
}

func validateHelperUnitContents(raw []byte, expected map[string]string) error {
	if len(raw) == 0 || len(raw) > linuxUnitMaximumBytes || strings.ContainsAny(string(raw), "\x00\r") {
		return ErrUnsafePath
	}
	section := ""
	seen := map[string]bool{}
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			section = strings.TrimSuffix(strings.TrimPrefix(line, "["), "]")
			if section != "Service" && section != "Unit" && section != "Install" {
				return ErrUnsafePath
			}
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok || seen[section+"."+k] {
			return ErrUnsafePath
		}
		if strings.ContainsRune(line, '\\') && (section != "Service" || k != "ReadWritePaths" && k != "ReadOnlyPaths" && k != "BindPaths") {
			return ErrUnsafePath
		}
		seen[section+"."+k] = true
		if section == "Service" {
			if want, exists := expected[k]; !exists || v != want {
				return ErrUnsafePath
			}
		} else if section == "Install" {
			if k != "WantedBy" || v != "multi-user.target" {
				return ErrUnsafePath
			}
		} else if section != "Unit" || (k != "Description" && k != "After" && k != "Wants") {
			return ErrUnsafePath
		}
	}
	for k := range expected {
		if !seen["Service."+k] {
			return ErrUnsafePath
		}
	}
	return nil
}

func inspectLinuxHelperOverrides(probe linuxProvisionProbe) error {
	for _, base := range linuxSystemdUnitRoots {
		candidate := filepath.Join(base, "codemcp-worker-helper.service")
		if candidate != linuxWorkerHelperUnit {
			if _, err := probe.lstat(candidate); err == nil {
				return ErrUnsafePath
			} else if !errors.Is(err, os.ErrNotExist) {
				return err
			}
		}
		for _, name := range []string{"codemcp-worker-helper.service.d", "codemcp-.service.d", "service.d"} {
			path := filepath.Join(base, name)
			if _, err := probe.lstat(path); err == nil {
				return ErrUnsafePath
			} else if !errors.Is(err, os.ErrNotExist) {
				return err
			}
		}
	}
	return nil
}

var helperShowKeys = []string{
	"Id", "LoadState", "ActiveState", "SubState", "UnitFileState", "FragmentPath", "DropInPaths",
	"Type", "User", "Group", "SupplementaryGroups", "DynamicUser", "ExecStart", "MainPID",
	"NoNewPrivileges", "PrivateTmp", "PrivateDevices", "ProtectSystem", "ProtectHome", "ProtectKernelTunables",
	"ProtectKernelModules", "ProtectControlGroups", "RestrictSUIDSGID", "LockPersonality", "CapabilityBoundingSet",
	"AmbientCapabilities", "UMask", "ReadWritePaths", "ReadOnlyPaths", "BindPaths", "RestrictAddressFamilies", "SystemCallArchitectures",
	"RestrictRealtime", "MemoryDenyWriteExecute", "ProtectProc",
}

func linuxWorkerHelperSystemdShow() ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	args := []string{"--system", "show", "--no-pager", "--no-legend"}
	for _, p := range helperShowKeys {
		args = append(args, "--property="+p)
	}
	args = append(args, "codemcp-worker-helper.service")
	cmd := exec.CommandContext(ctx, "/usr/bin/systemctl", args...)
	var out limitedSystemdWriter
	cmd.Stdout = &out
	err := cmd.Run()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return out.Bytes(), err
}

func parseHelperShow(raw []byte) (map[string]string, string) {
	if len(raw) == 0 || len(raw) > linuxSystemdOutputLimit || strings.ContainsAny(string(raw), "\x00\r") {
		return nil, "helper_systemd_invalid"
	}
	allowed := map[string]bool{}
	for _, k := range helperShowKeys {
		allowed[k] = true
	}
	p := map[string]string{}
	seen := map[string]bool{}
	for _, line := range strings.Split(strings.TrimSuffix(string(raw), "\n"), "\n") {
		k, v, ok := strings.Cut(line, "=")
		if !ok || !allowed[k] || seen[k] {
			return nil, "helper_systemd_malformed"
		}
		seen[k] = true
		p[k] = v
	}
	for _, k := range helperShowKeys {
		if _, ok := p[k]; !ok {
			return nil, "helper_systemd_missing_" + k
		}
	}
	return p, ""
}

func rootHelperCredentials(raw []byte) bool {
	values := map[string]string{}
	for _, line := range strings.Split(string(raw), "\n") {
		key, val, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		if key == "Uid" || key == "Gid" || key == "Groups" || key == "CapEff" || key == "CapPrm" || key == "CapBnd" || key == "CapAmb" || key == "CapInh" || key == "NoNewPrivs" {
			if _, exists := values[key]; exists {
				return false
			}
			values[key] = strings.TrimSpace(val)
		}
	}
	for _, key := range []string{"Uid", "Gid"} {
		parts := strings.Fields(values[key])
		if len(parts) != 4 {
			return false
		}
		for _, part := range parts {
			if part != "0" {
				return false
			}
		}
	}
	if (values["Groups"] != "" && values["Groups"] != "0") ||
		values["CapAmb"] != "0000000000000000" ||
		values["CapInh"] != "0000000000000000" || values["NoNewPrivs"] != "1" {
		return false
	}
	mask := worker.LinuxHelperCapabilityMask
	for _, key := range []string{"CapEff", "CapPrm", "CapBnd"} {
		caps, err := strconv.ParseUint(values[key], 16, 64)
		if err != nil || caps != mask {
			return false
		}
	}
	return true
}
