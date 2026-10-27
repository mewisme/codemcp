//go:build linux

package worker

import (
	"context"
	"errors"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"testing"

	"golang.org/x/sys/unix"
)

func TestLinuxPrivilegedHelperRejectsNestedUserNamespaceMaps(t *testing.T) {
	for _, tc := range []struct {
		mapping string
		valid   bool
	}{
		{"0 0 4294967295\n", true},
		{"0 1000 1\n1 100000 65536\n", false},
		{"0 0 1\n", false},
		{"0 0 4294967296\n", false},
		{"0 0 4294967295\n1 1 1\n", false},
		{"invalid\n", false},
	} {
		if actual := linuxFullIdentityMap(tc.mapping); actual != tc.valid {
			t.Fatalf("namespace identity map accepted=%v want=%v: %q", actual, tc.valid, tc.mapping)
		}
	}
	if os.Getuid() != 0 || os.Geteuid() != 0 {
		if err := linuxHelperPrivileges(); !errors.Is(err, ErrUnprovisioned) {
			t.Fatalf("unprivileged process given root-helper capabilities: %v", err)
		}
	}
}

func TestLinuxAuthorityRefusesUnprivilegedProcess(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, req := syntheticWorkerConfig()
	if os.Geteuid() != 0 {
		if _, err := NewLinuxPrivilegedAuthority(cfg); !errors.Is(err, ErrUnprovisioned) {
			t.Fatalf("unprivileged helper constructed: %v", err)
		}
		a := &LinuxPrivilegedAuthority{config: cfg}
		lease := RootLease{Request: req, File: FileIdentity{Device: 1, Inode: 2}}
		if err := a.ProvisionRoot(context.Background(), lease); !errors.Is(err, ErrUnprovisioned) {
			t.Fatalf("unprivileged provisioning accepted: %v", err)
		}
		if err := a.ReleaseRoot(context.Background(), lease); !errors.Is(err, ErrUnprovisioned) {
			t.Fatalf("unprivileged release accepted: %v", err)
		}
		if _, err := a.InspectWorkerAccess(context.Background(), lease, cfg.OperatorConfigRoots); !errors.Is(err, ErrUnprovisioned) {
			t.Fatalf("unprivileged access proof accepted: %v", err)
		}
	}
	var absent *LinuxPrivilegedAuthority
	if err := absent.ProvisionRoot(context.Background(), RootLease{}); !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("nil authority accepted: %v", err)
	}
	for _, invalid := range []string{"", ".", "..", "../operator", "home/.cm"} {
		if fd, err := linuxOpenChild(-1, invalid); !errors.Is(err, ErrUnsafePath) {
			if fd >= 0 {
				unix.Close(fd)
			}
			t.Fatalf("unsafe child %q accepted: %v", invalid, err)
		}
	}
}

func TestLinuxOperatorRootAttestationRejectsMutableAndAmbiguousPaths(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	base := t.TempDir()
	operator := filepath.Join(base, "operator")
	if err := os.Mkdir(operator, 0700); err != nil {
		t.Fatal(err)
	}
	cfg := Config{BrokerUID: uint32(os.Geteuid()), ControllerUID: uint32(os.Geteuid()) + 1}
	if err := linuxAttestOperatorRoot(cfg, operator); err != nil {
		t.Skipf("strict mount/path policy does not accept disposable fixture: %v", err)
	}
	if err := os.Chmod(base, 0777); err != nil {
		t.Fatal(err)
	}
	if err := linuxAttestOperatorRoot(cfg, operator); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("worker-writable operator ancestor accepted: %v", err)
	}
	if err := os.Chmod(base, 0700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(base, "alias")
	if err := os.Symlink(operator, alias); err != nil {
		t.Fatal(err)
	}
	if err := linuxAttestOperatorRoot(cfg, alias); err == nil {
		t.Fatal("symlinked operator root accepted")
	}
	if err := linuxAttestOperatorRoot(cfg, filepath.Join(base, "missing")); err == nil {
		t.Fatal("nonexistent operator root accepted as an access denial")
	}
}

func privilegedWorkerFixture(t *testing.T) (*LinuxPrivilegedAuthority, RootLease, string) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if err := linuxHelperPrivileges(); err != nil {
		t.Skipf("separately privileged helper test requires root and OS capabilities: %v", err)
	}
	lookup := func(id string) (uint32, uint32) {
		t.Helper()
		account, err := user.LookupId(id)
		if err != nil {
			t.Skipf("disposable test cannot use OS principal %s: %v", id, err)
		}
		uid, e1 := strconv.ParseUint(account.Uid, 10, 32)
		gid, e2 := strconv.ParseUint(account.Gid, 10, 32)
		if e1 != nil || e2 != nil || uid == 0 || gid == 0 {
			t.Skip("test requires distinct non-root OS accounts")
		}
		return uint32(uid), uint32(gid)
	}
	controllerUID, controllerGID := lookup("1")
	brokerUID, brokerGID := lookup("2")
	workerUID, workerGID := lookup("65534")
	if controllerUID == workerUID || controllerGID == workerGID ||
		brokerUID == controllerUID || brokerGID == controllerGID ||
		brokerUID == workerUID || brokerGID == workerGID {
		t.Skip("three distinct non-root accounts required")
	}
	base := t.TempDir()
	testParent := filepath.Dir(base)
	if testParent != os.TempDir() && filepath.Dir(testParent) == os.TempDir() {
		if err := os.Chmod(testParent, 0711); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chmod(base, 0711); err != nil {
		t.Fatal(err)
	}
	parent := filepath.Join(base, "staging")
	if err := os.Mkdir(parent, 0711); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(parent, int(controllerUID), int(controllerGID)); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(parent, "worker")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(root, int(controllerUID), int(controllerGID)); err != nil {
		t.Fatal(err)
	}
	operator := filepath.Join(base, "operator")
	workspace := filepath.Join(base, "workspace")
	for path, mode := range map[string]os.FileMode{operator: 0700, workspace: 0755} {
		if err := os.Mkdir(path, mode); err != nil {
			t.Fatal(err)
		}
	}
	cfg := Config{
		BrokerUID: brokerUID, BrokerGID: brokerGID,
		ControllerUID: controllerUID, ControllerGID: controllerGID,
		StagingParent: parent, OperatorConfigRoots: []string{operator},
	}
	a, err := NewLinuxPrivilegedAuthority(cfg)
	if err != nil {
		t.Fatal(err)
	}
	a.cleanup.Store(cleanupStoreFixture(t, cfg))
	req := Request{
		WorkspaceID: "synthetic-workspace", AttemptID: "synthetic-attempt",
		WorkspaceRoot: workspace, Root: root, WorkerUID: workerUID, WorkerGID: workerGID,
	}
	var st unix.Stat_t
	if err := unix.Stat(root, &st); err != nil {
		t.Fatal(err)
	}
	lease := RootLease{Request: req, File: FileIdentity{Device: uint64(st.Dev), Inode: st.Ino}}
	return a, lease, operator
}

func TestLinuxAuthorityProvisionInspectReleaseWithRealWorkerIdentity(t *testing.T) {
	a, lease, operator := privilegedWorkerFixture(t)
	ctx := context.Background()
	if err := a.ProvisionRoot(ctx, lease); err != nil {
		t.Fatal(err)
	}
	report, err := a.InspectWorkerAccess(ctx, lease, []string{operator})
	if err != nil {
		t.Fatalf("independent credential-switched OS probe failed: %v", err)
	}
	if err := validateAccessReport(a.config, lease, report); err != nil {
		t.Fatalf("actual helper result invalid: %v", err)
	}
	if _, err := a.InspectWorkerAccess(ctx, lease, []string{lease.Request.WorkspaceRoot}); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("replacement operator root accepted: %v", err)
	}
	if err := os.Chmod(operator, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := a.InspectWorkerAccess(ctx, lease, []string{operator}); !errors.Is(err, ErrAccess) {
		t.Fatalf("operator root with worker read/traverse access accepted: %v", err)
	}
	if err := os.Chmod(operator, 0700); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(filepath.Dir(operator), "outside")
	if err := os.WriteFile(outside, []byte("protected"), 0600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(lease.Request.Root, "home", "link")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	if err := os.Lchown(link, int(lease.Request.WorkerUID), int(lease.Request.WorkerGID)); err != nil {
		t.Fatal(err)
	}
	if err := a.ReleaseRoot(ctx, lease); err != nil {
		t.Fatalf("descriptor-pinned release failed: %v", err)
	}
	if data, err := os.ReadFile(outside); err != nil || string(data) != "protected" {
		t.Fatalf("release followed worker symlink outside the root: %v", err)
	}
	if _, err := os.Lstat(lease.Request.Root); !os.IsNotExist(err) {
		t.Fatalf("leased root was not removed: %v", err)
	}
	if err := a.ReleaseRoot(ctx, lease); err == nil {
		t.Fatal("replayed release accepted")
	}
}

func TestLinuxAuthorityRejectsReplacedAndAmbiguousRoot(t *testing.T) {
	a, lease, _ := privilegedWorkerFixture(t)
	wrong := lease
	wrong.File.Inode++
	if err := a.ProvisionRoot(context.Background(), wrong); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("replaced inode accepted: %v", err)
	}
	if err := os.Mkdir(filepath.Join(lease.Request.Root, "unexpected"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := a.ProvisionRoot(context.Background(), lease); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("nonempty staging root accepted: %v", err)
	}
	if err := os.Remove(filepath.Join(lease.Request.Root, "unexpected")); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(lease.Request.Root, lease.Request.Root+"-old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(lease.Request.Root+"-old", lease.Request.Root); err != nil {
		t.Fatal(err)
	}
	if err := a.ProvisionRoot(context.Background(), lease); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("symlinked staged root accepted: %v", err)
	}
}
