//go:build linux

package linuxbackend

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker/osprovision"
)

type testGate struct {
	allow bool
	calls int
}

func (g *testGate) Authorize(_ context.Context, _ osprovision.Operation, _ *osprovision.Resource) error {
	g.calls++
	if !g.allow {
		return errors.New("receipt not verified")
	}
	return nil
}

type testExecutor struct {
	calls   []ServiceOperation
	actions []string
	states  map[string]osprovision.ServiceState
}

func (e *testExecutor) InspectService(_ context.Context, name string) (osprovision.ServiceState, error) {
	return e.states[name], nil
}

func (e *testExecutor) Execute(_ context.Context, op ServiceOperation) error {
	e.calls = append(e.calls, op)
	return nil
}

func (e *testExecutor) ExecuteService(_ context.Context, action osprovision.ServiceAction, name string) error {
	e.actions = append(e.actions, string(action)+":"+name)
	state := e.states[name]
	switch action {
	case osprovision.EnableService:
		state.Enabled = true
	case osprovision.DisableService:
		state.Enabled = false
	case osprovision.StartService:
		state.Active = true
	case osprovision.StopService:
		state.Active = false
	}
	if e.states == nil {
		e.states = map[string]osprovision.ServiceState{}
	}
	e.states[name] = state
	return nil
}

func setupBackend(t *testing.T, op osprovision.Operation) (*Backend, string, *testGate, *testExecutor) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	root := t.TempDir()
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{"run", "var/lib", "etc/systemd/system"} {
		if err := os.MkdirAll(filepath.Join(root, rel), 0755); err != nil {
			t.Fatal(err)
		}
	}
	fd, err := unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		t.Fatal(err)
	}
	gate, runner := &testGate{allow: true}, &testExecutor{}
	b, err := newWithRoot(fd, os.Geteuid(), os.Getegid(), os.Geteuid, Config{Operation: op, Gate: gate, Executor: runner, Units: unitContents()})
	if err != nil {
		unix.Close(fd)
		var s unix.Stat_t
		unix.Stat(root, &s)
		t.Fatalf("newWithRoot: %v (uid=%d gid=%d root=%d:%d mode=%#o)", err, os.Geteuid(), os.Getegid(), s.Uid, s.Gid, s.Mode)
	}
	t.Cleanup(func() { b.Close() })
	return b, root, gate, runner
}

func uidgid() (int, int) {
	uid, gid := os.Geteuid(), os.Getegid()
	if uid == 0 {
		uid = 31001
	}
	if gid == 0 {
		gid = 31001
	}
	return uid, gid
}

func directory() osprovision.Resource {
	u, g := uidgid()
	return osprovision.Resource{Kind: osprovision.Directory, Name: "/var/lib/codemcp/broker", UID: u, GID: g, Mode: 0700}
}

func unitContents() map[string][]byte {
	return map[string][]byte{"/etc/systemd/system/codemcp-credential-broker.service": []byte("[Unit]\nDescription=CodeMCP private broker\n[Service]\nExecStart=/usr/bin/true\n")}
}

func unitWith(data []byte) osprovision.Resource {
	sum := sha256.Sum256(data)
	return osprovision.Resource{Kind: osprovision.Unit, Name: "/etc/systemd/system/codemcp-credential-broker.service", Digest: hex.EncodeToString(sum[:])}
}

func TestDirectoryCreateInspectRemove(t *testing.T) {
	b, root, _, _ := setupBackend(t, osprovision.Install)
	r := directory()
	ctx := context.Background()
	seen, err := b.Inspect(ctx, r)
	if err != nil || seen.Exists || !seen.SafeChain || !seen.NoFollow {
		t.Fatalf("preflight: %+v %v", seen, err)
	}
	if err := b.Create(ctx, r); err != nil {
		t.Fatal(err)
	}
	seen, err = b.Inspect(ctx, r)
	if err != nil || !seen.Exists || !seen.OperatorOwned || seen.UID != r.UID || seen.GID != r.GID || seen.Mode != r.Mode {
		t.Fatalf("created: %+v %v", seen, err)
	}
	if err := b.Create(ctx, r); err == nil {
		t.Fatal("duplicate creation accepted")
	}
	fd, err := unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	uninstall, err := newWithRoot(fd, os.Geteuid(), os.Getegid(), os.Geteuid, Config{Operation: osprovision.Uninstall, Gate: &testGate{allow: true}})
	if err != nil {
		t.Fatal(err)
	}
	defer uninstall.Close()
	if err := uninstall.Remove(ctx, r); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "var/lib/codemcp/broker")); !os.IsNotExist(err) {
		t.Fatalf("directory not removed: %v", err)
	}
}

func TestBackendRejectsInvalidResourcesBeforeAuthorization(t *testing.T) {
	for _, resource := range []osprovision.Resource{
		{Kind: osprovision.Principal, Name: "cm_worker", UID: 31002, GID: 31002},
		{Kind: osprovision.Directory, Name: "/run/codemcp/worker", UID: 31002, GID: 31002, Mode: 0700},
	} {
		var invalid []osprovision.Resource
		for _, value := range []int64{-1, 0, 1<<32 - 1, 1 << 32, 1<<32 + 31002, 1<<63 - 1} {
			if strconv.IntSize == 32 && value > 1<<31-1 {
				continue
			}
			badUID, badGID := resource, resource
			badUID.UID, badGID.GID = int(value), int(value)
			invalid = append(invalid, badUID, badGID)
		}
		if resource.Kind == osprovision.Principal {
			badMode, badDigest := resource, resource
			badMode.Mode, badDigest.Digest = 0700, strings.Repeat("a", 64)
			invalid = append(invalid, badMode, badDigest)
		}
		for i, bad := range invalid {
			t.Run(string(resource.Kind)+"/"+strconv.Itoa(i), func(t *testing.T) {
				backend, root, gate, executor := setupBackend(t, osprovision.Install)
				ctx := context.Background()
				_, inspectErr := backend.Inspect(ctx, bad)
				for _, err := range []error{inspectErr, backend.Create(ctx, bad), backend.Repair(ctx, bad), backend.Remove(ctx, bad)} {
					if !errors.Is(err, osprovision.ErrUnsafe) {
						t.Fatalf("invalid resource reached OS boundary: %+v: %v", bad, err)
					}
				}
				if gate.calls != 0 || len(executor.calls) != 0 || len(executor.actions) != 0 {
					t.Fatal("invalid resource reached authorization or service lifecycle")
				}
				if _, err := os.Stat(filepath.Join(root, "run/codemcp")); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("invalid resource changed runtime directories: %v", err)
				}
				if _, err := os.Stat(filepath.Join(root, "var/lib/codemcp")); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("invalid resource changed persistent directories: %v", err)
				}
			})
		}
	}
}

func TestDirectoryRejectsForeignAndSymlink(t *testing.T) {
	b, root, _, _ := setupBackend(t, osprovision.Install)
	r := directory()
	if err := os.Mkdir(filepath.Join(root, "var/lib/codemcp"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "var/lib/codemcp/broker"), 0700); err != nil {
		t.Fatal(err)
	}
	seen, err := b.Inspect(context.Background(), r)
	if err != nil || !seen.Exists || seen.OperatorOwned {
		t.Fatalf("foreign directory accepted: %+v %v", seen, err)
	}
	if err := b.Create(context.Background(), r); err == nil {
		t.Fatal("foreign directory overwritten")
	}
	if err := os.Remove(filepath.Join(root, "var/lib/codemcp/broker")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("worker", filepath.Join(root, "var/lib/codemcp/broker")); err != nil {
		t.Fatal(err)
	}
	if _, err := b.Inspect(context.Background(), r); err == nil {
		t.Fatal("symlink accepted")
	}
}

func TestDirectoryMarkerTamperAndNonempty(t *testing.T) {
	b, root, _, _ := setupBackend(t, osprovision.Install)
	r := directory()
	if err := b.Create(context.Background(), r); err != nil {
		t.Fatal(err)
	}
	name := filepath.Join(root, "var/lib/codemcp/broker")
	if err := os.WriteFile(filepath.Join(name, "work"), []byte("retain"), 0600); err != nil {
		if os.Geteuid() != 0 {
			t.Skipf("owner mismatch: %v", err)
		}
		t.Fatal(err)
	}
	fd, err := unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		t.Fatal(err)
	}
	u, err := newWithRoot(fd, os.Geteuid(), os.Getegid(), os.Geteuid, Config{Operation: osprovision.Uninstall, Gate: &testGate{allow: true}, Executor: &testExecutor{}})
	if err != nil {
		t.Fatal(err)
	}
	defer u.Close()
	if err := u.Remove(context.Background(), r); err == nil {
		t.Fatal("nonempty directory deleted")
	}
	if _, err := os.Stat(name); err != nil {
		t.Fatalf("lost directory: %v", err)
	}
	if err := os.Remove(filepath.Join(name, "work")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "var/lib/codemcp/.broker.codemcp-owner"), []byte("forged"), 0600); err != nil {
		t.Fatal(err)
	}
	seen, err := u.Inspect(context.Background(), r)
	if err == nil && seen.OperatorOwned {
		t.Fatal("corrupt owner seal accepted")
	}
	if err := u.Remove(context.Background(), r); err == nil {
		t.Fatal("tampered owner seal accepted for delete")
	}
}

func TestUnitAtomicCreateDigestAndTamper(t *testing.T) {
	b, root, _, _ := setupBackend(t, osprovision.Install)
	payload := unitContents()["/etc/systemd/system/codemcp-credential-broker.service"]
	r := unitWith(payload)
	if err := b.Create(context.Background(), r); err != nil {
		t.Fatal(err)
	}
	seen, err := b.Inspect(context.Background(), r)
	if err != nil || !seen.OperatorOwned || seen.Digest != r.Digest || seen.Mode != 0644 {
		t.Fatalf("unit mismatch: %+v %v", seen, err)
	}
	if err := b.Create(context.Background(), r); err == nil {
		t.Fatal("unit overwritten")
	}
	filename := filepath.Join(root, "etc/systemd/system/codemcp-credential-broker.service")
	if err := os.WriteFile(filename, []byte("modified"), 0644); err != nil {
		t.Fatal(err)
	}
	seen, err = b.Inspect(context.Background(), r)
	if err != nil || seen.OperatorOwned {
		t.Fatalf("tampered unit ownership accepted: %+v %v", seen, err)
	}
}

func TestUnitRepairAndInodeReplacementRefused(t *testing.T) {
	b, root, _, _ := setupBackend(t, osprovision.Install)
	data := unitContents()["/etc/systemd/system/codemcp-credential-broker.service"]
	r := unitWith(data)
	if err := b.Create(context.Background(), r); err != nil {
		t.Fatal(err)
	}
	changed := []byte("[Service]\nExecStart=/usr/bin/false\n")
	fd, err := unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		t.Fatal(err)
	}
	bRepair, err := newWithRoot(fd, os.Geteuid(), os.Getegid(), os.Geteuid, Config{
		Operation: osprovision.Repair, Gate: &testGate{allow: true}, Units: map[string][]byte{r.Name: changed},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer bRepair.Close()
	next := unitWith(changed)
	if err := bRepair.Repair(context.Background(), next); err != nil {
		t.Fatal(err)
	}
	seen, err := bRepair.Inspect(context.Background(), next)
	if err != nil || !seen.OperatorOwned || seen.Digest != next.Digest {
		t.Fatalf("repaired: %+v %v", seen, err)
	}
	oldFile := filepath.Join(root, "etc/systemd/system/codemcp-credential-broker.service")
	if err := os.Remove(oldFile); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(oldFile, changed, 0644); err != nil {
		t.Fatal(err)
	}
	if err := bRepair.Repair(context.Background(), next); err == nil {
		t.Fatal("foreign replacement accepted")
	}
}

func TestUninstallRejectsChangedUnitAndReloadIsBounded(t *testing.T) {
	b, root, _, runner := setupBackend(t, osprovision.Install)
	payload := unitContents()["/etc/systemd/system/codemcp-credential-broker.service"]
	r := unitWith(payload)
	if err := b.Create(context.Background(), r); err != nil {
		t.Fatal(err)
	}
	if err := b.ReloadUnits(context.Background()); err != nil || len(runner.calls) != 1 || runner.calls[0] != DaemonReload {
		t.Fatalf("unexpected executor calls %+v %v", runner.calls, err)
	}
	fd, err := unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		t.Fatal(err)
	}
	u, err := newWithRoot(fd, os.Geteuid(), os.Getegid(), os.Geteuid, Config{Operation: osprovision.Uninstall, Gate: &testGate{allow: true}, Executor: &testExecutor{}})
	if err != nil {
		t.Fatal(err)
	}
	defer u.Close()
	r.Digest = hex.EncodeToString(make([]byte, 32))
	if err := u.Remove(context.Background(), r); err == nil {
		t.Fatal("changed digest accepted")
	}
	r = unitWith(payload)
	if err := u.Remove(context.Background(), r); err != nil {
		t.Fatal(err)
	}
}

func TestAuthorityPrincipalAndPathFailClosed(t *testing.T) {
	b, _, gate, _ := setupBackend(t, osprovision.Install)
	ctx := context.Background()
	r := directory()
	gate.allow = false
	if _, err := b.Inspect(ctx, r); !errors.Is(err, osprovision.ErrAuthority) {
		t.Fatal(err)
	}
	if err := b.Create(ctx, r); !errors.Is(err, osprovision.ErrAuthority) {
		t.Fatal(err)
	}
	gate.allow = true
	b.uid = func() int { return -1 }
	if err := b.Create(ctx, r); !errors.Is(err, osprovision.ErrAuthority) {
		t.Fatal(err)
	}
	b.uid = os.Geteuid
	if err := b.Create(ctx, osprovision.Resource{Kind: osprovision.Directory, Name: "/etc/passwd", UID: r.UID, GID: r.GID, Mode: 0700}); !errors.Is(err, osprovision.ErrUnsafe) {
		t.Fatal(err)
	}
	if _, err := b.Inspect(ctx, osprovision.Resource{Kind: osprovision.Principal, Name: "cm_broker", UID: 31001, GID: 31001}); !errors.Is(err, osprovision.ErrUnsupported) {
		t.Fatal(err)
	}
	gate.allow = false
	if err := b.ReloadUnits(ctx); !errors.Is(err, osprovision.ErrAuthority) {
		t.Fatal(err)
	}
}

func TestAncestorSymlinkDenied(t *testing.T) {
	b, root, _, _ := setupBackend(t, osprovision.Install)
	if err := os.RemoveAll(filepath.Join(root, "var/lib")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("run", filepath.Join(root, "var/lib")); err != nil {
		t.Fatal(err)
	}
	if _, err := b.Inspect(context.Background(), directory()); err == nil {
		t.Fatal("ancestor symlink accepted")
	}
}

func TestUntrustedAncestorAndMarkerSymlinkDenied(t *testing.T) {
	b, root, _, _ := setupBackend(t, osprovision.Install)
	if err := os.Chmod(filepath.Join(root, "var/lib"), 0777); err != nil {
		t.Fatal(err)
	}
	if _, err := b.Inspect(context.Background(), directory()); !errors.Is(err, osprovision.ErrUnsafe) {
		t.Fatalf("writable parent accepted: %v", err)
	}
	payload := unitContents()["/etc/systemd/system/codemcp-credential-broker.service"]
	unit := unitWith(payload)
	if err := b.Create(context.Background(), unit); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(root, "etc/systemd/system/.codemcp-credential-broker.service.codemcp-owner")
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("codemcp-credential-broker.service", marker); err != nil {
		t.Fatal(err)
	}
	if _, err := b.Inspect(context.Background(), unit); err == nil {
		t.Fatal("symlinked owner marker accepted")
	}
}

func TestDigestIntentAndExecutorFailClosed(t *testing.T) {
	b, root, _, _ := setupBackend(t, osprovision.Install)
	unit := unitWith(unitContents()["/etc/systemd/system/codemcp-credential-broker.service"])
	unit.Digest = hex.EncodeToString(make([]byte, 32))
	if err := b.Create(context.Background(), unit); !errors.Is(err, osprovision.ErrUnsafe) {
		t.Fatalf("mismatched service digest accepted: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "etc/systemd/system/codemcp-credential-broker.service")); !os.IsNotExist(err) {
		t.Fatalf("unapproved service file written: %v", err)
	}
	if err := b.Remove(context.Background(), directory()); !errors.Is(err, osprovision.ErrAuthority) {
		t.Fatalf("wrong intent accepted: %v", err)
	}
	if err := b.Repair(context.Background(), unit); !errors.Is(err, osprovision.ErrAuthority) {
		t.Fatalf("wrong repair intent accepted: %v", err)
	}
	if err := (SystemctlExecutor{}).Execute(context.Background(), ServiceOperation("useradd")); !errors.Is(err, osprovision.ErrUnsupported) {
		t.Fatalf("unexpected operation accepted: %v", err)
	}
	fd, err := unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		t.Fatal(err)
	}
	withoutExecutor, err := newWithRoot(fd, os.Geteuid(), os.Getegid(), os.Geteuid, Config{Operation: osprovision.Uninstall, Gate: &testGate{allow: true}})
	if err != nil {
		t.Fatal(err)
	}
	defer withoutExecutor.Close()
	if err := withoutExecutor.ReloadUnits(context.Background()); !errors.Is(err, osprovision.ErrUnsupported) {
		t.Fatalf("missing executor not rejected: %v", err)
	}
}

func TestServiceLifecycleAuthorizationAndRollback(t *testing.T) {
	b, root, gate, runner := setupBackend(t, osprovision.Install)
	r := unitWith(unitContents()["/etc/systemd/system/codemcp-credential-broker.service"])
	ctx := context.Background()
	if err := b.Service(ctx, osprovision.EnableService, r); !errors.Is(err, osprovision.ErrUnsafe) {
		t.Fatalf("unowned unit activated: %v", err)
	}
	if err := b.Create(ctx, r); err != nil {
		t.Fatal(err)
	}
	for _, action := range []osprovision.ServiceAction{osprovision.EnableService, osprovision.StartService} {
		if err := b.Service(ctx, action, r); err != nil {
			t.Fatal(err)
		}
	}
	if len(runner.actions) != 2 {
		t.Fatalf("missing lifecycle actions: %+v", runner.actions)
	}
	if err := b.Service(ctx, osprovision.StopService, r); !errors.Is(err, osprovision.ErrAuthority) {
		t.Fatalf("wrong operation accepted: %v", err)
	}
	gate.allow = false
	if err := b.UndoService(ctx, osprovision.StopService, r); !errors.Is(err, osprovision.ErrAuthority) {
		t.Fatalf("unapproved rollback accepted: %v", err)
	}
	gate.allow = true
	for _, action := range []osprovision.ServiceAction{osprovision.StopService, osprovision.DisableService} {
		if err := b.UndoService(ctx, action, r); err != nil {
			t.Fatal(err)
		}
	}
	if err := b.UndoCreated(ctx, r); err != nil {
		t.Fatalf("owned unit rollback failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "etc/systemd/system/codemcp-credential-broker.service")); !os.IsNotExist(err) {
		t.Fatalf("rollback retained unit: %v", err)
	}
	if err := b.UndoCreated(ctx, r); !errors.Is(err, osprovision.ErrUnsafe) {
		t.Fatalf("second rollback accepted: %v", err)
	}
}

func TestSystemctlExecutorRefusesUnknownUnitAndAction(t *testing.T) {
	executor := SystemctlExecutor{}
	for _, tc := range []struct {
		action osprovision.ServiceAction
		unit   string
	}{
		{osprovision.EnableService, "../../etc/passwd"},
		{osprovision.ServiceAction("mask"), "codemcp-credential-broker.service"},
		{osprovision.DisableService, "ssh.service"},
	} {
		if err := executor.ExecuteService(context.Background(), tc.action, tc.unit); !errors.Is(err, osprovision.ErrUnsafe) && !errors.Is(err, osprovision.ErrUnsupported) {
			t.Fatalf("unsafe service execution accepted: %s %s, %v", tc.action, tc.unit, err)
		}
	}
}

func TestLoadedSystemdUnitRefusesOverridesAndStaleState(t *testing.T) {
	name := "codemcp-credential-broker.service"
	valid := "Id=" + name + "\nLoadState=loaded\nFragmentPath=/etc/systemd/system/" + name +
		"\nDropInPaths=\nTransient=no\nNeedDaemonReload=no\n"
	if !verifiedLoadedUnit(valid, name) {
		t.Fatal("owned loaded unit rejected")
	}
	for _, bad := range []string{
		strings.Replace(valid, "DropInPaths=", "DropInPaths=/etc/systemd/system/override.conf", 1),
		strings.Replace(valid, "NeedDaemonReload=no", "NeedDaemonReload=yes", 1),
		strings.Replace(valid, "Transient=no", "Transient=yes", 1),
		strings.Replace(valid, "LoadState=loaded", "LoadState=masked", 1),
		strings.Replace(valid, "FragmentPath=/etc/systemd/system/", "FragmentPath=/run/systemd/system/", 1),
		valid + "Id=" + name + "\n",
		strings.TrimSuffix(valid, "\n"),
		strings.Replace(valid, "Id="+name, "Id=ssh.service", 1),
	} {
		if verifiedLoadedUnit(bad, name) {
			t.Fatalf("unsafe systemd view accepted: %q", bad)
		}
	}
}

func TestServiceStateRejectsAmbiguousSystemdTransitions(t *testing.T) {
	name := "codemcp-credential-broker.service"
	valid := "Id=" + name + "\nLoadState=loaded\nFragmentPath=/etc/systemd/system/" + name +
		"\nDropInPaths=\nTransient=no\nNeedDaemonReload=no\nUnitFileState=enabled\nActiveState=active\n"
	state, err := parseLoadedServiceState(valid, name)
	if err != nil || !state.Enabled || !state.Active {
		t.Fatalf("trusted state rejected: %+v %v", state, err)
	}
	for _, mutation := range []string{
		strings.Replace(valid, "UnitFileState=enabled", "UnitFileState=indirect", 1),
		strings.Replace(valid, "UnitFileState=enabled", "UnitFileState=masked", 1),
		strings.Replace(valid, "ActiveState=active", "ActiveState=activating", 1),
		strings.Replace(valid, "ActiveState=active", "ActiveState=failed", 1),
		strings.Replace(valid, "NeedDaemonReload=no", "NeedDaemonReload=yes", 1),
		strings.Replace(valid, "DropInPaths=", "DropInPaths=/tmp/override.conf", 1),
		valid + "UnitFileState=enabled\n",
		strings.TrimSuffix(valid, "\n"),
	} {
		if _, err := parseLoadedServiceState(mutation, name); !errors.Is(err, osprovision.ErrUnsafe) {
			t.Fatalf("untrusted state accepted: %q", mutation)
		}
	}
}

func TestInterruptedProvisioningRequiresExplicitReplay(t *testing.T) {
	b, root, _, _ := setupBackend(t, osprovision.Install)
	r := directory()
	ctx := context.Background()
	parent, name, missing, err := b.intentParent(r, true)
	if err != nil || missing {
		t.Fatalf("intent parent: %v, %v", missing, err)
	}
	if err := b.beginIntent(parent, name, b.config.Operation, r); err != nil {
		t.Fatal(err)
	}
	unix.Close(parent)
	if _, err := b.Inspect(ctx, r); err != nil {
		t.Fatal(err)
	}
	if err := b.Create(ctx, r); !errors.Is(err, osprovision.ErrUnsafe) {
		t.Fatalf("stale pending intent silently replayed: %v", err)
	}
	if err := b.ReplayPending(ctx, r); err != nil {
		t.Fatal(err)
	}
	if err := b.Create(ctx, r); err != nil {
		t.Fatalf("fresh approved create after replay: %v", err)
	}
	seen, err := b.Inspect(ctx, r)
	if err != nil || !seen.OperatorOwned {
		t.Fatalf("resource not owned after replay: %+v %v", seen, err)
	}
	if _, err := os.Stat(filepath.Join(root, "var/lib/codemcp/.broker.codemcp-intent")); !os.IsNotExist(err) {
		t.Fatalf("intent survived committed create: %v", err)
	}
}

func TestInterruptedUnitCreationIsReplayedOnlyForExactExpectedInode(t *testing.T) {
	b, root, _, _ := setupBackend(t, osprovision.Install)
	data := unitContents()["/etc/systemd/system/codemcp-credential-broker.service"]
	r := unitWith(data)
	ctx := context.Background()
	parent, name, _, err := b.intentParent(r, false)
	if err != nil {
		t.Fatal(err)
	}
	if err := b.beginIntent(parent, name, b.config.Operation, r); err != nil {
		t.Fatal(err)
	}
	unix.Close(parent)
	path := filepath.Join(root, "etc/systemd/system/codemcp-credential-broker.service")
	if err := os.WriteFile(path, []byte("foreign"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := b.ReplayPending(ctx, r); !errors.Is(err, osprovision.ErrUnsafe) {
		t.Fatalf("changed unit accepted for recovery: %v", err)
	}
	if contents, err := os.ReadFile(path); err != nil || string(contents) != "foreign" {
		t.Fatalf("replay destroyed foreign unit: %q %v", contents, err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0644); err != nil {
		t.Fatal(err)
	}
	if err := b.ReplayPending(ctx, r); err != nil {
		t.Fatalf("owned pending unit not safely cleared: %v", err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("orphaned unit after replay: %v", err)
	}
	if err := b.ReplayPending(ctx, r); err != nil {
		t.Fatalf("replay not idempotent: %v", err)
	}
}

func TestNoImplicitParentCreationDuringInspection(t *testing.T) {
	b, root, _, _ := setupBackend(t, osprovision.Install)
	r := directory()
	if _, err := b.Inspect(context.Background(), r); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "var/lib/codemcp")); !os.IsNotExist(err) {
		t.Fatalf("diagnostic inspection created parent: %v", err)
	}
}

func TestRepairCrashReplayAroundAtomicExchange(t *testing.T) {
	for _, phase := range []string{"before-stage", "staged", "exchanged", "sealed", "backup-removed"} {
		t.Run(phase, func(t *testing.T) {
			install, root, _, _ := setupBackend(t, osprovision.Install)
			old := unitWith(unitContents()["/etc/systemd/system/codemcp-credential-broker.service"])
			if err := install.Create(context.Background(), old); err != nil {
				t.Fatal(err)
			}
			newData := []byte("[Unit]\nDescription=Updated fixture\n[Service]\nExecStart=/usr/bin/true\n")
			next := unitWith(newData)
			fd, err := unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
			if err != nil {
				t.Fatal(err)
			}
			repair, err := newWithRoot(fd, os.Geteuid(), os.Getegid(), os.Geteuid,
				Config{Operation: osprovision.Repair, Gate: &testGate{allow: true}, Units: map[string][]byte{next.Name: newData}})
			if err != nil {
				t.Fatal(err)
			}
			defer repair.Close()
			parent, name, _, err := repair.parent(next.Name, false)
			if err != nil {
				t.Fatal(err)
			}
			previous, exists, err := repair.readStamp(parent, name)
			if err != nil || !exists {
				t.Fatalf("old ownership not sealed: %v", err)
			}
			if err := repair.beginRepairIntent(parent, name, next, previous); err != nil {
				t.Fatal(err)
			}
			if phase != "before-stage" {
				if err := repair.stageRepairUnit(parent, name, newData); err != nil {
					t.Fatal(err)
				}
			}
			if phase == "exchanged" || phase == "sealed" || phase == "backup-removed" {
				if err := unix.Renameat2(parent, repairStageName(name), parent, name, unix.RENAME_EXCHANGE); err != nil {
					t.Fatal(err)
				}
				if err := unix.Fsync(parent); err != nil {
					t.Fatal(err)
				}
			}
			if phase == "sealed" || phase == "backup-removed" {
				currentFD, err := child(parent, name, unix.O_RDONLY)
				if err != nil {
					t.Fatal(err)
				}
				stamp, err := repair.stampFor(next, currentFD)
				unix.Close(currentFD)
				if err != nil || repair.replaceStamp(parent, name, stamp) != nil || unix.Fsync(parent) != nil {
					t.Fatalf("fixture stamp update failed: %v", err)
				}
			}
			if phase == "backup-removed" {
				if err := unix.Unlinkat(parent, repairStageName(name), 0); err != nil {
					t.Fatal(err)
				}
			}
			unix.Close(parent)
			if err := repair.ReplayPending(context.Background(), next); err != nil {
				t.Fatalf("replay refused approved partial repair: %v", err)
			}
			seen, err := repair.Inspect(context.Background(), next)
			want := old.Digest
			if phase == "exchanged" || phase == "sealed" || phase == "backup-removed" {
				want = next.Digest
			}
			if err != nil || !seen.OperatorOwned || seen.Digest != want {
				t.Fatalf("replayed unit not sealed: %+v, %v; want %s", seen, err, want)
			}
			for _, name := range []string{
				".codemcp-credential-broker.service.codemcp-intent",
				".codemcp-credential-broker.service.codemcp-repair-backup",
			} {
				if _, err := os.Stat(filepath.Join(root, "etc/systemd/system", name)); !os.IsNotExist(err) {
					t.Fatalf("pending repair artifact survived: %s: %v", name, err)
				}
			}
			if err := repair.ReplayPending(context.Background(), next); err != nil {
				t.Fatalf("repeated repair replay mutated state: %v", err)
			}
		})
	}
}

func TestRepairRejectsForeignBackupBeforeAnyMutation(t *testing.T) {
	install, root, _, _ := setupBackend(t, osprovision.Install)
	old := unitWith(unitContents()["/etc/systemd/system/codemcp-credential-broker.service"])
	if err := install.Create(context.Background(), old); err != nil {
		t.Fatal(err)
	}
	newData := []byte("[Service]\nExecStart=/usr/bin/false\n")
	next := unitWith(newData)
	fd, err := unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		t.Fatal(err)
	}
	repair, err := newWithRoot(fd, os.Geteuid(), os.Getegid(), os.Geteuid,
		Config{Operation: osprovision.Repair, Gate: &testGate{allow: true}, Units: map[string][]byte{next.Name: newData}})
	if err != nil {
		t.Fatal(err)
	}
	defer repair.Close()
	backup := filepath.Join(root, "etc/systemd/system/.codemcp-credential-broker.service.codemcp-repair-backup")
	if err := os.WriteFile(backup, []byte("preexisting"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := repair.Repair(context.Background(), next); !errors.Is(err, osprovision.ErrUnsafe) {
		t.Fatalf("preexisting repair backup accepted: %v", err)
	}
	seen, err := repair.Inspect(context.Background(), old)
	if err != nil || !seen.OperatorOwned || seen.Digest != old.Digest {
		t.Fatalf("preexisting resource changed: %+v %v", seen, err)
	}
}
