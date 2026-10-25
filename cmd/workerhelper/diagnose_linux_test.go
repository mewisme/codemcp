//go:build linux

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"syscall"
	"testing"
	"time"
)

type syntheticHelperInfo struct {
	mode  os.FileMode
	uid   uint32
	gid   uint32
	nlink uint64
}

func (s syntheticHelperInfo) Name() string       { return "fixture" }
func (s syntheticHelperInfo) Size() int64        { return 0 }
func (s syntheticHelperInfo) Mode() os.FileMode  { return s.mode }
func (s syntheticHelperInfo) ModTime() time.Time { return time.Time{} }
func (s syntheticHelperInfo) IsDir() bool        { return s.mode.IsDir() }
func (s syntheticHelperInfo) Sys() any {
	return &syscall.Stat_t{Uid: s.uid, Gid: s.gid, Nlink: s.nlink}
}

func TestUnprivilegedHelperDiagnosticsNeverClaimReadiness(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	fixtures := map[string]syntheticHelperInfo{
		helperPolicyFile:      {mode: 0400, nlink: 1},
		helperSocketDirectory: {mode: os.ModeDir | 0710, gid: 3001, nlink: 2},
		helperReplayDirectory: {mode: os.ModeDir | 0700, nlink: 2},
	}
	probe := func(path string) (os.FileInfo, error) {
		value, ok := fixtures[path]
		if !ok {
			return nil, os.ErrNotExist
		}
		return value, nil
	}
	good := inspectHelperMetadata(probe)
	if good.NativeWorkerReady || !good.PolicyRootOwned || !good.SocketDirectoryRootOwned ||
		!good.ReplayRootOwned || good.Reason != "helper_socket_endpoint_and_live_os_principal_unverified" {
		t.Fatalf("misleading diagnostic: %+v", good)
	}
	for _, tc := range []struct {
		path   string
		value  syntheticHelperInfo
		reason string
	}{
		{helperPolicyFile, syntheticHelperInfo{mode: 0644, nlink: 1}, "private_operator_helper_policy_untrusted_metadata"},
		{helperSocketDirectory, syntheticHelperInfo{mode: os.ModeDir | 0770, gid: 3001, nlink: 2}, "privileged_helper_socket_directory_untrusted_metadata"},
		{helperReplayDirectory, syntheticHelperInfo{mode: os.ModeDir | 0700, uid: 3001, nlink: 2}, "root_helper_replay_journal_untrusted_metadata"},
	} {
		original := fixtures[tc.path]
		fixtures[tc.path] = tc.value
		result := inspectHelperMetadata(probe)
		if result.NativeWorkerReady || result.Reason != tc.reason {
			t.Fatalf("unsafe %s accepted: %+v", tc.path, result)
		}
		fixtures[tc.path] = original
	}
	delete(fixtures, helperSocketDirectory)
	result := inspectHelperMetadata(probe)
	if result.NativeWorkerReady || result.Reason != "privileged_helper_socket_directory_not_observable" {
		t.Fatalf("missing group socket directory allowed: %+v", result)
	}
	var output bytes.Buffer
	if err := diagnoseHelper(context.Background(), &output); err != nil {
		t.Fatal(err)
	}
	var decoded helperDiagnostic
	if err := json.Unmarshal(output.Bytes(), &decoded); err != nil || decoded.NativeWorkerReady {
		t.Fatalf("diagnostics must never signal native READY: %q %v", output.String(), err)
	}
	if err := run(context.Background(), []string{"--diagnose", "--serve"}); err == nil {
		t.Fatal("diagnose accepted service flag")
	}
	if err := run(context.Background(), []string{"--diagnose", "--policy", helperPolicyFile}); err == nil {
		t.Fatal("diagnose accepted private policy")
	}
}
