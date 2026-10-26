//go:build linux

package credentialbroker

import (
	"bytes"
	"context"
	"debug/elf"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func rootlessSubordinateStart(path, username string, owner, forbidden uint64) (uint64, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Split(strings.TrimSpace(line), ":")
		if len(fields) != 3 || (fields[0] != username && fields[0] != strconv.FormatUint(owner, 10)) {
			continue
		}
		start, startErr := strconv.ParseUint(fields[1], 10, 32)
		count, countErr := strconv.ParseUint(fields[2], 10, 32)
		if startErr != nil || countErr != nil || start == 0 || count < 4 || start+4 > 1<<32 || (forbidden >= start && forbidden < start+4) {
			continue
		}
		return start, nil
	}
	return 0, fmt.Errorf("%s needs a subordinate range of at least four IDs for %s, excluding host ID %d", path, username, forbidden)
}

func TestRootlessSubordinateRangeValidation(t *testing.T) {
	path := filepath.Join(t.TempDir(), "subuid")
	for _, tc := range []struct {
		name, data string
		valid      bool
	}{
		{"valid", "someone:50000:100\nfixture:100000:65536\n", true},
		{"numeric-user", "1000:200000:4\n", true},
		{"other-user", "someone:100000:4\n", false},
		{"short", "fixture:100000:3\n", false},
		{"host-id-overlap", "fixture:1000:4\n", false},
		{"host-root", "fixture:0:4\n", false},
		{"overflow", "fixture:4294967294:4\n", false},
		{"malformed", "fixture:abc:4\n", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := os.WriteFile(path, []byte(tc.data), 0600); err != nil {
				t.Fatal(err)
			}
			_, err := rootlessSubordinateStart(path, "fixture", 1000, 1000)
			if (err == nil) != tc.valid {
				t.Fatalf("unexpected subordinate mapping acceptance: %v", err)
			}
		})
	}
}

func TestRootlessMultiUIDAcceptance(t *testing.T) {
	if os.Getenv("_CM_BROKER_ROOTLESS_ENTRY") != "" {
		t.Fatal("nested rootless test launcher")
	}
	strict := os.Getenv("CM_BROKER_ROOTLESS_REQUIRED") == "1"
	unavailable := func(reason string) {
		t.Helper()
		message := "ROOTLESS_E2E NOT_VERIFIED: " + reason
		if strict {
			t.Fatal(message)
		}
		t.Skip(message + "; set CM_BROKER_ROOTLESS_REQUIRED=1 to require acceptance")
	}
	if os.Getuid() == 0 || os.Geteuid() == 0 || os.Getgid() == 0 || os.Getegid() == 0 {
		if os.Getenv("CM_BROKER_ROOTLESS_MANUAL") != "1" {
			unavailable("requires an unprivileged host UID/GID; pre-mapped namespaces must opt in with CM_BROKER_ROOTLESS_MANUAL=1")
		}
		if err := requireStaticRootlessTestBinary(os.Args[0]); err != nil {
			t.Fatal("ROOTLESS_E2E NOT_VERIFIED: ", err)
		}
		for _, kind := range []string{"uid", "gid"} {
			data, err := os.ReadFile("/proc/self/" + kind + "_map")
			if err != nil {
				t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: cannot inspect preprovisioned %s map: %v", kind, err)
			}
			if err := validateRootlessIDMap(string(data), []uint64{0, 1, 2, 3, 4}); err != nil {
				t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: manual %s map cannot prove five distinct non-root outside principals: %v", kind, err)
			}
		}
		if err := syscall.Setgroups(nil); err != nil {
			t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: manual namespace cannot clear supplementary groups: %v", err)
		}
		requireRootlessBrokerNamespace(t, 0, 1, 2, 3, 4)
		t.Setenv("_CM_BROKER_ROOTLESS_ENTRY", "1")
		TestRootlessNamespaceEntry(t)
		return
	}
	if os.Getenv("CM_BROKER_ROOTLESS_MANUAL") == "1" {
		t.Fatal("ROOTLESS_E2E NOT_VERIFIED: manual mapping requires namespace-local root with five independently mapped non-root host UID/GIDs")
	}
	unshare, err := exec.LookPath("unshare")
	if err != nil {
		unavailable("install util-linux unshare")
	}
	for _, helper := range []string{"newuidmap", "newgidmap"} {
		if _, err := exec.LookPath(helper); err != nil {
			unavailable("install uidmap/shadow-utils " + helper)
		}
	}
	if err := requireStaticRootlessTestBinary(os.Args[0]); err != nil {
		unavailable(err.Error())
	}
	current, err := user.Current()
	if err != nil || current.Username == "" {
		unavailable(fmt.Sprintf("cannot resolve caller for /etc/subuid and /etc/subgid: %v", err))
	}
	uid, gid := uint64(os.Getuid()), uint64(os.Getgid())
	subuid, err := rootlessSubordinateStart("/etc/subuid", current.Username, uid, uid)
	if err != nil {
		unavailable(err.Error())
	}
	subgid, err := rootlessSubordinateStart("/etc/subgid", current.Username, uid, gid)
	if err != nil {
		unavailable(err.Error())
	}
	args := []string{
		"--user", "--mount", "--pid", "--fork", "--kill-child", "--propagation=private", "--setgroups=allow",
		fmt.Sprintf("--map-users=0:%d:1", uid), fmt.Sprintf("--map-users=1:%d:4", subuid),
		fmt.Sprintf("--map-groups=0:%d:1", gid), fmt.Sprintf("--map-groups=1:%d:4", subgid),
	}
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	preflight := exec.CommandContext(ctx, unshare, append(append([]string{}, args...), "true")...)
	if out, err := preflight.CombinedOutput(); err != nil {
		reason := fmt.Sprintf("multi-UID user namespace preflight failed: %v (%s)", err, strings.TrimSpace(string(out)))
		if rootlessKernelUnavailable(string(out)) {
			unavailable(reason)
		}
		t.Fatal("ROOTLESS_E2E NOT_VERIFIED: " + reason)
	}
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	configDir := t.TempDir()
	cmd := exec.CommandContext(ctx, unshare, append(args, binary, "-test.run=^TestRootlessNamespaceEntry$", "-test.v")...)
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"), "HOME=" + configDir, "CM_CONFIG_DIR=" + configDir,
		"_CM_BROKER_ROOTLESS_ENTRY=1", "CM_BROKER_ROOTLESS_E2E=1", "CM_BROKER_CROSS_UID_TEST=1",
	}
	output, err := cmd.CombinedOutput()
	t.Logf("rootless kernel acceptance:\n%s", output)
	if err != nil {
		t.Fatalf("ROOTLESS_E2E acceptance failed after namespace preflight: %v", err)
	}
}

func rootlessKernelUnavailable(output string) bool {
	output = strings.ToLower(output)
	return strings.Contains(output, "unshare failed: operation not permitted") ||
		strings.Contains(output, "unshare failed: permission denied") ||
		strings.Contains(output, "unshare failed: function not implemented") ||
		strings.Contains(output, "unshare failed: not supported")
}

func TestRootlessKernelPreflightClassification(t *testing.T) {
	for _, tc := range []struct {
		output  string
		missing bool
	}{
		{"unshare: unshare failed: Operation not permitted", true},
		{"unshare: unshare failed: Permission denied", true},
		{"unshare: failed to execute newuidmap: No such file or directory", false},
		{"newuidmap: uid range not allowed", false},
		{"newgidmap: write to gid_map failed: Operation not permitted", false},
		{"unshare: unrecognized option '--map-users'", false},
		{"unshare: invalid mapping argument", false},
	} {
		if rootlessKernelUnavailable(tc.output) != tc.missing {
			t.Fatalf("preflight misclassified %q", tc.output)
		}
	}
}

func requireStaticRootlessTestBinary(path string) error {
	binary, err := elf.Open(path)
	if err != nil {
		return err
	}
	defer binary.Close()
	for _, segment := range binary.Progs {
		if segment.Type == elf.PT_INTERP {
			return fmt.Errorf("compile a static test binary with CGO_ENABLED=0 for the private rootless fixture")
		}
	}
	return nil
}

func TestRootlessStaticBinaryContract(t *testing.T) {
	if os.Getenv("CM_BROKER_TEST_STATIC") != "1" {
		t.Skip("only executed by the explicit static-binary verification harness")
	}
	if err := requireStaticRootlessTestBinary(os.Args[0]); err != nil {
		t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: %v", err)
	}
}

var requiredRootlessKernelEvidence = []string{
	"--- PASS: TestRootlessBrokerPrivatePathKernelDAC",
	"--- PASS: TestScopedBrokerRealProcessAuthenticatedUnixIPC",
	"ROOTLESS_E2E resource=broker_vault/master.key action=read UID=2 result=DENIED",
	"ROOTLESS_E2E resource=broker_vault/master.key action=write UID=3 result=DENIED",
	"ROOTLESS_E2E resource=broker_vault/vault.sqlite action=read UID=4 result=DENIED",
	"ROOTLESS_E2E resource=broker_vault/master.key action=read UID=1 result=ALLOWED",
	"ROOTLESS_E2E resource=nonce/used-nonce action=read UID=2 result=DENIED",
	"ROOTLESS_E2E resource=worker/private-worker-state action=read UID=2 result=DENIED",
	"ROOTLESS_E2E resource=operator_config/protected-config action=read UID=1 result=DENIED",
	"ROOTLESS_E2E unix_socket UID=2 GID=2 kernel_connect=EACCES",
	"ROOTLESS_E2E unix_socket group_member_UID=3 kernel_connect=ALLOWED broker_peer_auth=DENIED",
	"ROOTLESS_E2E worker_signed_replay=DENIED same_broker_UID_signed_operation=DENIED nonce_unconsumed=VERIFIED",
	"ROOTLESS_E2E scoped_broker_restart=1 persisted_nonce_replay=DENIED fresh_signed_scope=ALLOWED",
	"ROOTLESS_E2E scoped_broker_restart=2 persisted_nonce_replay=DENIED fresh_signed_scope=ALLOWED",
	"ROOTLESS_E2E native_broker authorized_status=NOT_READY signed_scope=DENIED credential_export=DENIED worker_UID=3=DENIED",
	"ROOTLESS_E2E forged_broker_UID=1 valid_socket_metadata=YES READY_status=DENIED",
}

func missingRootlessKernelEvidence(output []byte) string {
	for _, proof := range requiredRootlessKernelEvidence {
		if !bytes.Contains(output, []byte(proof)) {
			return proof
		}
	}
	return ""
}

func TestRootlessKernelEvidenceMarkerValidation(t *testing.T) {
	complete := strings.Join(requiredRootlessKernelEvidence, "\n")
	if got := missingRootlessKernelEvidence([]byte(complete)); got != "" {
		t.Fatalf("synthetic evidence parser fixture missing %q", got)
	}
	for i, proof := range requiredRootlessKernelEvidence {
		incomplete := append([]string{}, requiredRootlessKernelEvidence[:i]...)
		incomplete = append(incomplete, requiredRootlessKernelEvidence[i+1:]...)
		if got := missingRootlessKernelEvidence([]byte(strings.Join(incomplete, "\n"))); got != proof {
			t.Fatalf("missing kernel evidence was accepted or misclassified: removed=%q got=%q", proof, got)
		}
	}
}

func TestRootlessNamespaceEntry(t *testing.T) {
	if os.Getenv("_CM_BROKER_ROOTLESS_ENTRY") != "1" {
		t.Skip("only executed by the rootless namespace launcher")
	}
	if os.Getuid() != 0 || os.Getgid() != 0 {
		t.Fatal("rootless namespace launcher did not map host user to namespace root")
	}
	for _, kind := range []string{"uid", "gid"} {
		data, err := os.ReadFile("/proc/self/" + kind + "_map")
		if err != nil {
			t.Fatal(err)
		}
		if err := validateRootlessIDMap(string(data), []uint64{0, 1, 2, 3, 4}); err != nil {
			t.Fatalf("unsafe %s map: %v", kind, err)
		}
	}
	if err := syscall.Setgroups(nil); err != nil {
		t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: cannot clear inherited supplementary groups in rootless namespace: %v", err)
	}
	groups, err := os.Getgroups()
	if err != nil || len(groups) != 0 {
		t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: supplementary group clearance failed: groups=%v err=%v", groups, err)
	}
	root := filepath.Join(t.TempDir(), "root")
	for _, dir := range []string{root, filepath.Join(root, "tmp"), filepath.Join(root, "proc"), filepath.Join(root, "testbin")} {
		if err := os.Mkdir(dir, 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(dir, 0755); err != nil {
			t.Fatal(err)
		}
	}
	target := filepath.Join(root, "testbin", "credentialbroker.test")
	source, err := os.Open(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	copyTarget, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0755)
	if err != nil {
		t.Fatal(err)
	}
	_, copyErr := io.Copy(copyTarget, source)
	closeErr := copyTarget.Close()
	if copyErr != nil || closeErr != nil {
		t.Fatalf("cannot stage static test executable: %v / %v", copyErr, closeErr)
	}
	if err := os.Chmod(target, 0755); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mount("proc", filepath.Join(root, "proc"), "proc", 0, ""); err != nil {
		t.Fatalf("ROOTLESS_E2E NOT_VERIFIED: cannot mount private procfs in test namespace: %v", err)
	}
	t.Cleanup(func() {
		if err := syscall.Unmount(filepath.Join(root, "proc"), syscall.MNT_DETACH); err != nil {
			t.Errorf("cannot unmount private procfs: %v", err)
		}
	})
	cmd := exec.Command("/testbin/credentialbroker.test", "-test.run=^(TestRootlessBrokerPrivatePathKernelDAC|TestScopedBrokerRealProcessAuthenticatedUnixIPC)$", "-test.v")
	cmd.SysProcAttr = &syscall.SysProcAttr{Chroot: root, Credential: &syscall.Credential{Uid: 0, Gid: 0, Groups: []uint32{}}}
	cmd.Env = []string{"HOME=/tmp", "TMPDIR=/tmp", "CM_CONFIG_DIR=/tmp", "CM_BROKER_ROOTLESS_E2E=1", "CM_BROKER_CROSS_UID_TEST=1"}
	cmd.Dir = "/"
	var output bytes.Buffer
	cmd.Stdout, cmd.Stderr = &output, &output
	if err := cmd.Run(); err != nil {
		t.Fatalf("ROOTLESS_E2E nested test failure: %v\n%s", err, output.String())
	}
	if missing := missingRootlessKernelEvidence(output.Bytes()); missing != "" {
		t.Fatalf("ROOTLESS_E2E missing required kernel evidence %q", missing)
	}
	t.Log("ROOTLESS_E2E vault_key_nonce_worker_operator_dac=VERIFIED endpoint_peer_auth=VERIFIED broker_restarts=2 readiness_fail_closed=VERIFIED")
	t.Logf("ROOTLESS_E2E verified distinct kernel identities, DAC and authenticated IPC:\n%s", output.String())
}
