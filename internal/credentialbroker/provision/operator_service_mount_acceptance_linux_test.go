//go:build linux

package provision

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

type nativeWorkspaceMountEvidence struct {
	UID             int    `json:"uid"`
	WorkspaceWrite  bool   `json:"workspace_write"`
	PrivateVisible  bool   `json:"private_visible"`
	UnrelatedError  int    `json:"unrelated_error"`
	WorkspaceDevice uint64 `json:"workspace_device"`
	WorkspaceInode  uint64 `json:"workspace_inode"`
}

func TestNativeWorkspaceMountProbe(t *testing.T) {
	if os.Getenv("CM_NATIVE_WORKSPACE_MOUNT_PROBE") != "1" {
		return
	}
	workspace := os.Getenv("CM_NATIVE_MOUNT_WORKSPACE")
	private := os.Getenv("CM_NATIVE_MOUNT_PRIVATE")
	unrelated := os.Getenv("CM_NATIVE_MOUNT_UNRELATED")
	if workspace == "" || private == "" || unrelated == "" {
		t.Fatal("isolated mount probe paths are required")
	}
	result := nativeWorkspaceMountEvidence{UID: os.Getuid()}
	if err := os.WriteFile(filepath.Join(workspace, "accepted"), []byte("native workspace"), 0600); err == nil {
		result.WorkspaceWrite = true
	}
	_, privateErr := os.Stat(private)
	result.PrivateVisible = !os.IsNotExist(privateErr)
	file, err := os.OpenFile(unrelated, os.O_WRONLY|os.O_APPEND, 0)
	if err == nil {
		_, err = file.WriteString("unexpected")
		_ = file.Close()
	}
	if err != nil {
		var errno syscall.Errno
		if errors.As(err, &errno) {
			result.UnrelatedError = int(errno)
		}
	}
	info, err := os.Stat(workspace)
	if err != nil {
		t.Fatal(err)
	}
	stat := info.Sys().(*syscall.Stat_t)
	result.WorkspaceDevice, result.WorkspaceInode = uint64(stat.Dev), stat.Ino
	if err := json.NewEncoder(os.Stdout).Encode(result); err != nil {
		t.Fatal(err)
	}
}

func TestNativeWorkspaceServiceMountContract(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if os.Getenv("CM_NATIVE_WORKSPACE_MOUNT_TEST") != "1" {
		t.Skip("opt in with CM_NATIVE_WORKSPACE_MOUNT_TEST=1 on an unprivileged Linux user service manager")
	}
	if os.Getuid() == 0 || os.Getgid() == 0 {
		t.Fatal("mount acceptance requires an unprivileged user; it never provisions a root service")
	}
	for _, tool := range []string{"systemd-run", "systemctl"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Fatal(err)
		}
	}
	busRoot := filepath.Join("/run/user", strconv.Itoa(os.Getuid()))
	bus, err := os.Lstat(filepath.Join(busRoot, "bus"))
	if err != nil || bus.Mode()&os.ModeSocket == 0 {
		t.Fatal("mount acceptance requires the current user's service bus")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := os.MkdirTemp(home, ".cm-native-mount-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(fixture) })
	workspace := filepath.Join(fixture, "workspace with space")
	if err := os.MkdirAll(filepath.Join(workspace, "config"), 0700); err != nil {
		t.Fatal(err)
	}
	private := filepath.Join(fixture, "private-marker")
	if err := os.WriteFile(private, []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	unrelatedRoot, err := os.MkdirTemp("/run/lock", "cm-native-readonly-")
	if err != nil {
		t.Fatal("mount acceptance needs a disposable user-owned directory under /run/lock:", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(unrelatedRoot) })
	unrelated := filepath.Join(unrelatedRoot, "marker")
	if err := os.WriteFile(unrelated, []byte("unchanged"), 0600); err != nil {
		t.Fatal(err)
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	probe := filepath.Join(workspace, "mount-probe.test")
	if err := copyMountProbe(self, probe); err != nil {
		t.Fatal(err)
	}
	env := append(os.Environ(), "DBUS_SESSION_BUS_ADDRESS=unix:path="+filepath.Join(busRoot, "bus"), "XDG_RUNTIME_DIR="+busRoot)
	unit := "cm-native-mount-" + filepath.Base(fixture) + ".service"
	t.Cleanup(func() {
		for _, args := range [][]string{{"--user", "stop", unit}, {"--user", "reset-failed", unit}} {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			cmd := exec.CommandContext(ctx, "systemctl", args...)
			cmd.Env = env
			_ = cmd.Run()
			cancel()
		}
	})
	output := filepath.Join(t.TempDir(), "mount-evidence")
	requirements := helperRequirements(LinuxWorkerHelperPolicy{SocketPath: "/run/codemcp/worker-helper/verify.sock",
		ReplayDirectory: "/var/lib/codemcp/helper-replay", StagingParent: "/var/lib/codemcp/worker-staging",
		Process: &worker.LinuxProcessSupervisorConfig{StateDirectory: "/var/lib/codemcp/worker-process-records",
			CgroupRoot: "/sys/fs/cgroup/codemcp-worker", WorkspaceRoots: []string{workspace}}})
	args := []string{"--user", "--unit=" + unit, "--property=Type=oneshot", "--property=RemainAfterExit=yes", "--property=PrivateUsers=yes",
		"--property=StandardOutput=append:" + output, "--property=StandardError=append:" + output,
		"--property=ReadWritePaths=" + requirements["BindPaths"]}
	for _, key := range []string{"ProtectSystem", "ProtectHome", "PrivateTmp", "NoNewPrivileges", "BindPaths"} {
		args = append(args, "--property="+key+"="+requirements[key])
	}
	for key, value := range map[string]string{"CM_CONFIG_DIR": filepath.Join(workspace, "config"), "CM_NATIVE_WORKSPACE_MOUNT_PROBE": "1",
		"CM_NATIVE_MOUNT_WORKSPACE": workspace, "CM_NATIVE_MOUNT_PRIVATE": private, "CM_NATIVE_MOUNT_UNRELATED": unrelated} {
		args = append(args, "--setenv="+key+"="+value)
	}
	args = append(args, probe, "-test.run=^TestNativeWorkspaceMountProbe$")
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "systemd-run", args...)
	cmd.Env = env
	if data, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("user-service mount fixture failed: %v\n%s", err, data)
	}
	show := exec.CommandContext(ctx, "systemctl", "--user", "show", unit, "--property=BindPaths", "--property=ReadWritePaths")
	show.Env = env
	properties, err := show.Output()
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(strings.TrimSpace(string(properties)), "\n") {
		key, value, ok := strings.Cut(line, "=")
		if !ok || key == "BindPaths" && !systemdBindPathsMatch(value, requirements["BindPaths"]) ||
			key == "ReadWritePaths" && !systemdPathListMatches(value, requirements["BindPaths"]) {
			t.Fatalf("live service path representation was not verified: %s", line)
		}
	}
	data, err := os.ReadFile(output)
	if err != nil {
		t.Fatal(err)
	}
	var evidence nativeWorkspaceMountEvidence
	found := false
	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(line, "{") {
			if found || json.Unmarshal([]byte(line), &evidence) != nil {
				t.Fatalf("ambiguous mount fixture evidence: %s", data)
			}
			found = true
		}
	}
	info, err := os.Stat(workspace)
	if err != nil {
		t.Fatal(err)
	}
	stat := info.Sys().(*syscall.Stat_t)
	marker, err := os.ReadFile(unrelated)
	if err != nil {
		t.Fatal(err)
	}
	if !found || evidence.UID != os.Getuid() || !evidence.WorkspaceWrite || evidence.PrivateVisible ||
		evidence.UnrelatedError != int(syscall.EROFS) || evidence.WorkspaceDevice != uint64(stat.Dev) || evidence.WorkspaceInode != stat.Ino || string(marker) != "unchanged" {
		t.Fatalf("workspace mount contract not established: %+v\n%s", evidence, data)
	}
	t.Log("LINUX_USER_SERVICE_MOUNT_CONTRACT_VERIFIED; MULTI_UID_AND_CGROUP_AUTHORITY_NOT_VERIFIED")
}

func copyMountProbe(source, target string) error {
	input, err := os.Open(source)
	if err != nil {
		return err
	}
	defer input.Close()
	output, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0700)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(output, input)
	closeErr := output.Close()
	return errors.Join(copyErr, closeErr)
}
