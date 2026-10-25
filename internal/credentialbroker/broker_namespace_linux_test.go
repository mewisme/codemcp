//go:build linux

package credentialbroker

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

func validateRootlessIDMap(contents string, principals []uint64) error {
	const upper = uint64(1) << 32
	mapped := make(map[uint64]uint64, len(principals))
	ranges := make([][2]uint64, 0)
	for _, line := range strings.Split(strings.TrimSpace(contents), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 3 {
			return fmt.Errorf("invalid namespace mapping line")
		}
		var values [3]uint64
		for index, field := range fields {
			n, err := strconv.ParseUint(field, 10, 32)
			if err != nil {
				return fmt.Errorf("invalid namespace mapping number: %w", err)
			}
			values[index] = n
		}
		inside, outside, count := values[0], values[1], values[2]
		if count == 0 || inside+count > upper || outside+count > upper || outside == 0 {
			return fmt.Errorf("initial/root UID or invalid mapping range")
		}
		for _, previous := range ranges {
			if inside < previous[1] && previous[0] < inside+count {
				return fmt.Errorf("overlapping namespace mappings")
			}
		}
		ranges = append(ranges, [2]uint64{inside, inside + count})
		for _, principal := range principals {
			if principal >= inside && principal-inside < count {
				mapped[principal] = outside + principal - inside
			}
		}
	}
	seen := make(map[uint64]bool, len(principals))
	for _, principal := range principals {
		host, exists := mapped[principal]
		if !exists || host == 0 || seen[host] {
			return fmt.Errorf("namespace principal %d is unmapped or shares an outside identity", principal)
		}
		seen[host] = true
	}
	return nil
}

func requireRootlessBrokerNamespace(t *testing.T, principals ...uint64) {
	t.Helper()
	if os.Getuid() != 0 || os.Geteuid() != 0 || os.Getgid() != 0 || os.Getegid() != 0 {
		t.Fatal("ROOTLESS_E2E NOT_VERIFIED: must already run as namespace-local UID/GID 0; no host elevation is performed")
	}
	groups, err := os.Getgroups()
	if err != nil {
		t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: cannot inspect supplementary groups: %v", err)
	}
	if err := validateRootlessSupplementaryGroups(groups); err != nil {
		t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: %v", err)
	}
	for _, kind := range []string{"uid", "gid"} {
		path := "/proc/self/" + kind + "_map"
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: cannot read %s: %v", path, err)
		}
		if err := validateRootlessIDMap(string(data), principals); err != nil {
			t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: unsafe %s mapping: %v; provision a rootless namespace with distinct nonzero outside IDs for %v", kind, err, principals)
		}
	}
	t.Logf("ROOTLESS_E2E namespace gate=verified local_UIDs=%v outside_UID_GIDs=distinct_nonroot", principals)
}

func validateRootlessSupplementaryGroups(groups []int) error {
	if len(groups) != 0 {
		return fmt.Errorf("supplementary groups %v could bypass isolated principal permissions", groups)
	}
	return nil
}

func TestRootlessSupplementaryGroupGate(t *testing.T) {
	for _, tc := range []struct {
		name   string
		groups []int
		allow  bool
	}{
		{"none", nil, true},
		{"root", []int{0}, false},
		{"socket-group", []int{3}, false},
		{"multiple", []int{0, 3}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if (validateRootlessSupplementaryGroups(tc.groups) == nil) != tc.allow {
				t.Fatalf("unexpected supplementary group gate for %v", tc.groups)
			}
		})
	}
}

func TestRootlessNamespaceMappingGate(t *testing.T) {
	for _, tc := range []struct {
		name    string
		mapText string
		allow   bool
	}{
		{"separate-rootless", "0 1000 1\n1 100000 4\n", true},
		{"initial-user-namespace", "0 0 4294967295\n", false},
		{"initial-root-with-other-map", "0 0 1\n1 100000 4\n", false},
		{"outside-root-on-unused-range", "0 1000 1\n1 100000 4\n10 0 1\n", false},
		{"single-mapped-user", "0 1000 1\n", false},
		{"unmapped-worker", "0 1000 1\n1 100000 2\n", false},
		{"overlapping", "0 1000 3\n2 100000 3\n", false},
		{"malformed", "0 1000\n", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := validateRootlessIDMap(tc.mapText, []uint64{0, 1, 2, 3, 4})
			if (err == nil) != tc.allow {
				t.Fatalf("unexpected mapping gate result: %v", err)
			}
		})
	}
}

type rootlessAccessProbe struct {
	Resource string `json:"resource"`
	Action   string `json:"action"`
	Path     string `json:"path"`
	Allow    bool   `json:"allow"`
}

type rootlessAccessMessage struct {
	UID    int                   `json:"uid"`
	GID    int                   `json:"gid"`
	Root   string                `json:"root"`
	Probes []rootlessAccessProbe `json:"probes"`
}

func testRootlessAccessOperation(probe rootlessAccessProbe) error {
	switch probe.Action {
	case "read":
		file, err := os.Open(probe.Path)
		if err != nil {
			return err
		}
		defer file.Close()
		var byteBuffer [1]byte
		_, err = file.Read(byteBuffer[:])
		return err
	case "write":
		file, err := os.OpenFile(probe.Path, os.O_WRONLY|os.O_APPEND, 0)
		if err != nil {
			return err
		}
		defer file.Close()
		_, err = file.Write([]byte("x"))
		return err
	case "list":
		_, err := os.ReadDir(probe.Path)
		return err
	case "create":
		path := filepath.Join(probe.Path, fmt.Sprintf("probe-%d", os.Getpid()))
		file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return err
		}
		if err = file.Close(); err != nil {
			return err
		}
		return os.Remove(path)
	case "traverse":
		_, err := os.Stat(probe.Path)
		return err
	default:
		return fmt.Errorf("unknown probe action")
	}
}

func TestRootlessAccessProcessHelper(t *testing.T) {
	if os.Getenv("_CM_BROKER_ACCESS_TEST_ROLE") != "probe" {
		t.Skip("only executed inside the explicit rootless access fixture")
	}
	if os.Getenv("CM_BROKER_ROOTLESS_E2E") != "1" {
		t.Fatal("ROOTLESS_E2E NOT_VERIFIED: child process missing explicit opt-in")
	}
	for _, kind := range []string{"uid", "gid"} {
		data, err := os.ReadFile("/proc/self/" + kind + "_map")
		if err != nil {
			t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: cannot read child %s mapping: %v", kind, err)
		}
		if err := validateRootlessIDMap(string(data), []uint64{0, 1, 2, 3, 4}); err != nil {
			t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: child has unsafe %s namespace mapping: %v", kind, err)
		}
	}
	var message rootlessAccessMessage
	if err := json.NewDecoder(os.Stdin).Decode(&message); err != nil {
		t.Fatal(err)
	}
	if os.Getuid() != message.UID || os.Geteuid() != message.UID ||
		os.Getgid() != message.GID || os.Getegid() != message.GID {
		t.Fatalf("kernel process principal differs from requested UID/GID %d/%d", message.UID, message.GID)
	}
	groups, err := os.Getgroups()
	if err != nil {
		t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: cannot inspect child groups: %v", err)
	}
	if err := validateRootlessSupplementaryGroups(groups); err != nil {
		t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: child %v", err)
	}
	if len(message.Probes) == 0 {
		t.Fatal("ROOTLESS_E2E NOT_VERIFIED: no kernel access probes were supplied")
	}
	if !filepath.IsAbs(message.Root) || filepath.Clean(message.Root) != message.Root ||
		!strings.HasPrefix(filepath.Base(message.Root), "broker-rootless-dac-") {
		t.Fatal("ROOTLESS_E2E NOT_VERIFIED: invalid synthetic fixture root")
	}
	rootInfo, err := os.Lstat(message.Root)
	if err != nil || !rootInfo.IsDir() || rootInfo.Mode().Perm() != 0711 {
		t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: synthetic fixture root unavailable: %v", err)
	}
	for _, probe := range message.Probes {
		relative, err := filepath.Rel(message.Root, probe.Path)
		if err != nil || relative == "." || relative == ".." || strings.HasPrefix(relative, ".."+string(os.PathSeparator)) {
			t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: probe escapes synthetic fixture: %s", probe.Resource)
		}
		err = testRootlessAccessOperation(probe)
		if probe.Allow && err != nil {
			t.Errorf("ROOTLESS_E2E resource=%s action=%s UID=%d expected=ALLOWED actual=%v", probe.Resource, probe.Action, message.UID, err)
		} else if !probe.Allow && !errors.Is(err, syscall.EACCES) && !errors.Is(err, syscall.EPERM) {
			t.Errorf("ROOTLESS_E2E resource=%s action=%s UID=%d expected=DENIED actual=%v", probe.Resource, probe.Action, message.UID, err)
		} else {
			result := "DENIED"
			if probe.Allow {
				result = "ALLOWED"
			}
			t.Logf("ROOTLESS_E2E resource=%s action=%s UID=%d result=%s", probe.Resource, probe.Action, message.UID, result)
		}
	}
}

func TestRootlessBrokerPrivatePathKernelDAC(t *testing.T) {
	if os.Getenv("CM_BROKER_ROOTLESS_E2E") != "1" {
		if os.Getenv("CM_BROKER_ROOTLESS_REQUIRED") == "1" {
			t.Fatal("ROOTLESS_E2E NOT_VERIFIED: CM_BROKER_ROOTLESS_E2E=1 is required for kernel DAC acceptance")
		}
		t.Skip("ROOTLESS_E2E NOT_VERIFIED: opt in with CM_BROKER_ROOTLESS_E2E=1 inside a preprovisioned rootless user namespace mapping UID/GID 0..4 to separate nonroot outside IDs")
	}
	requireRootlessBrokerNamespace(t, 0, 1, 2, 3, 4)
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	base := t.TempDir()
	// t.TempDir's per-test parent is private; allow traversal for switched UIDs.
	if err := os.Chmod(filepath.Dir(base), 0711); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(base, 0711); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(base, "broker-rootless-dac-fixture")
	if err := os.Mkdir(root, 0711); err != nil {
		t.Fatal(err)
	}
	type protectedRoot struct {
		name  string
		uid   int
		dir   string
		files []string
	}
	resources := []protectedRoot{
		{name: "broker_vault", uid: 1, dir: "vault", files: []string{"master.key", "vault.sqlite"}},
		{name: "nonce", uid: 1, dir: "nonce", files: []string{"used-nonce"}},
		{name: "worker", uid: 3, dir: "worker", files: []string{"private-worker-state"}},
		{name: "operator_config", uid: 4, dir: "operator-config", files: []string{"protected-config"}},
	}
	for _, resource := range resources {
		path := filepath.Join(root, resource.dir)
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
		for _, name := range resource.files {
			if err := os.WriteFile(filepath.Join(path, name), []byte("synthetic fixture"), 0600); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.Chown(path, resource.uid, resource.uid); err != nil {
			t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: cannot provision distinct namespace owner for %s: %v", resource.name, err)
		}
		for _, name := range resource.files {
			file := filepath.Join(path, name)
			if err := os.Chown(file, resource.uid, resource.uid); err != nil {
				t.Fatal(err)
			}
			info, err := os.Lstat(file)
			if err != nil {
				t.Fatal(err)
			}
			st, ok := info.Sys().(*syscall.Stat_t)
			if !ok || int(st.Uid) != resource.uid || int(st.Gid) != resource.uid ||
				!info.Mode().IsRegular() || info.Mode().Perm() != 0600 {
				t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: unexpected fixture owner/mode for %s/%s", resource.name, name)
			}
		}
		info, err := os.Lstat(path)
		if err != nil {
			t.Fatal(err)
		}
		st, ok := info.Sys().(*syscall.Stat_t)
		if !ok || int(st.Uid) != resource.uid || int(st.Gid) != resource.uid || info.Mode().Perm() != 0700 {
			t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: unexpected fixture owner/mode for %s", resource.name)
		}
	}
	binary := filepath.Join(root, "access-fixture.test")
	source, err := os.Open(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	target, err := os.OpenFile(binary, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0755)
	if err != nil {
		source.Close()
		t.Fatal(err)
	}
	_, copyErr := io.Copy(target, source)
	closeErr := target.Close()
	sourceErr := source.Close()
	if copyErr != nil || closeErr != nil || sourceErr != nil {
		t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: cannot prepare test executable: %v / %v / %v", copyErr, closeErr, sourceErr)
	}
	if err := os.Chmod(binary, 0755); err != nil {
		t.Fatal(err)
	}
	for _, principal := range []int{1, 2, 3, 4} {
		message := rootlessAccessMessage{UID: principal, GID: principal, Root: root}
		for _, resource := range resources {
			directory := filepath.Join(root, resource.dir)
			allow := principal == resource.uid
			for _, action := range []string{"list", "create"} {
				message.Probes = append(message.Probes, rootlessAccessProbe{Resource: resource.name, Action: action, Path: directory, Allow: allow})
			}
			for _, name := range resource.files {
				path := filepath.Join(directory, name)
				for _, action := range []string{"traverse", "read", "write"} {
					message.Probes = append(message.Probes, rootlessAccessProbe{Resource: resource.name + "/" + name, Action: action, Path: path, Allow: allow})
				}
			}
		}
		data, err := json.Marshal(message)
		if err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(binary, "-test.run=^TestRootlessAccessProcessHelper$", "-test.v")
		cmd.Dir = "/"
		cmd.Env = []string{"_CM_BROKER_ACCESS_TEST_ROLE=probe", "CM_BROKER_ROOTLESS_E2E=1", "CM_CONFIG_DIR=" + root, "HOME=" + root, "TMPDIR=" + root}
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{
			Uid: uint32(principal), Gid: uint32(principal), Groups: []uint32{},
		}}
		cmd.Stdin = bytes.NewReader(data)
		output, err := cmd.CombinedOutput()
		t.Logf("ROOTLESS_E2E principal_UID=%d actual_kernel_probe_output:\n%s", principal, output)
		if err != nil {
			t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: principal %d probe failed: %v", principal, err)
		}
	}
}
