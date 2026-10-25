//go:build linux

package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"syscall"
)

type helperDiagnostic struct {
	Platform                 string `json:"platform"`
	NativeWorkerReady        bool   `json:"native_worker_ready"`
	PolicyPresent            bool   `json:"policy_present"`
	PolicyRootOwned          bool   `json:"policy_root_owned"`
	SocketDirectoryPresent   bool   `json:"socket_directory_present"`
	SocketDirectoryRootOwned bool   `json:"socket_directory_root_owned"`
	ReplayPresent            bool   `json:"replay_present"`
	ReplayRootOwned          bool   `json:"replay_root_owned"`
	Reason                   string `json:"reason"`
}

func diagnoseHelper(ctx context.Context, out io.Writer) error {
	if ctx == nil || out == nil {
		return errors.New("invalid helper diagnostics request")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	result := inspectHelperMetadata(os.Lstat)
	if err := ctx.Err(); err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(result)
}

func inspectHelperMetadata(lstat func(string) (os.FileInfo, error)) helperDiagnostic {
	result := helperDiagnostic{Platform: "linux", Reason: "privileged_helper_os_boundary_not_attested"}
	if lstat == nil {
		return result
	}
	result.PolicyPresent, result.PolicyRootOwned = inspectNonsecretPath(lstat, helperPolicyFile, 0400, 0, false)
	result.SocketDirectoryPresent, result.SocketDirectoryRootOwned = inspectNonsecretPath(lstat, helperSocketDirectory, 0710, os.ModeDir, true)
	result.ReplayPresent, result.ReplayRootOwned = inspectNonsecretPath(lstat, helperReplayDirectory, 0700, os.ModeDir, false)
	if !result.PolicyPresent {
		result.Reason = "private_operator_helper_policy_missing"
	} else if !result.PolicyRootOwned {
		result.Reason = "private_operator_helper_policy_untrusted_metadata"
	} else if !result.SocketDirectoryPresent {
		result.Reason = "privileged_helper_socket_directory_not_observable"
	} else if !result.SocketDirectoryRootOwned {
		result.Reason = "privileged_helper_socket_directory_untrusted_metadata"
	} else if !result.ReplayPresent {
		result.Reason = "root_helper_replay_journal_missing"
	} else if !result.ReplayRootOwned {
		result.Reason = "root_helper_replay_journal_untrusted_metadata"
	} else {
		result.Reason = "helper_socket_endpoint_and_live_os_principal_unverified"
	}
	// Metadata can never authenticate an OS service, signing scope or worker.
	result.NativeWorkerReady = false
	return result
}

func inspectNonsecretPath(lstat func(string) (os.FileInfo, error), path string, mode os.FileMode, kind os.FileMode, grouped bool) (present, trusted bool) {
	info, err := lstat(path)
	if err != nil || info == nil {
		return false, false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat == nil {
		return true, false
	}
	modeType := info.Mode() & os.ModeType
	groupTrusted := stat.Gid == 0
	if grouped {
		groupTrusted = stat.Gid != 0 // dedicated broker group; require independent NSS/systemd verification
	}
	trusted = modeType == kind && info.Mode()&os.ModePerm == mode &&
		info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) == 0 &&
		stat.Uid == 0 && groupTrusted &&
		(kind != 0 || stat.Nlink == 1)
	return true, trusted
}
