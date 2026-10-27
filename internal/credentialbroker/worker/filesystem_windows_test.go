//go:build windows

package worker

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestWindowsWorkerPathsRejectDeviceAliasesAndStreams(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, path := range []string{`C:\workers\agent`, `D:\CodeMCP Data\leases`} {
		if !nativeWorkerPath(path) {
			t.Fatalf("canonical local path rejected: %q", path)
		}
	}
	for _, path := range []string{`\\server\share\worker`, `\\?\C:\worker`, `C:worker`, `C:\`, `C:\worker\..\other`, `C:\worker\key:stream`, `C:\worker.`, `C:\CON`, `C:\NUL.txt`, `C:\COM1`, `C:/worker`} {
		if nativeWorkerPath(path) {
			t.Fatalf("unsafe Windows path accepted: %q", path)
		}
	}
}

func TestWindowsLeaseACLGrantsHelperOnlyReadAccess(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, _ := sidWorkerConfig()
	sd, err := windowsLeaseDescriptor(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if !windowsDescriptorMatches(sd, cfg.BrokerSID, []windowsACE{{cfg.BrokerSID, workerAllFileRights, windows.ACCESS_ALLOWED_ACE_TYPE}, {cfg.HelperSID, workerHelperReadRights, windows.ACCESS_ALLOWED_ACE_TYPE}}) {
		t.Fatal("lease ACL changed canonical roles")
	}
	if workerHelperReadRights&(windows.WRITE_DAC|windows.WRITE_OWNER|windows.DELETE|windows.FILE_WRITE_DATA) != 0 {
		t.Fatal("helper received broker mutation authority")
	}
	for _, bad := range []string{
		strings.Replace(sd.String(), cfg.HelperSID, cfg.ControllerSID, 1),
		strings.Replace(sd.String(), "D:P", "D:", 1),
		"O:" + cfg.BrokerSID + "D:P(A;;FA;;;" + cfg.BrokerSID + ")(A;;FA;;;" + cfg.HelperSID + ")",
	} {
		changed, err := windows.SecurityDescriptorFromString(bad)
		if err != nil {
			t.Fatal(err)
		}
		if windowsDescriptorMatches(changed, cfg.BrokerSID, []windowsACE{{cfg.BrokerSID, workerAllFileRights, windows.ACCESS_ALLOWED_ACE_TYPE}, {cfg.HelperSID, workerHelperReadRights, windows.ACCESS_ALLOWED_ACE_TYPE}}) {
			t.Fatal("unsafe private lease ACL accepted")
		}
	}
}

func TestWindowsPrivateLeaseAncestorsRejectControllerMutation(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, _ := sidWorkerConfig()
	sd, err := windows.SecurityDescriptorFromString("O:" + cfg.ControllerSID + "D:P(A;;FA;;;" + cfg.ControllerSID + ")")
	if err != nil {
		t.Fatal(err)
	}
	if trustedWindowsAncestor(sd, cfg, true) {
		t.Fatal("controller-owned path admitted as broker-private storage")
	}
	if !trustedWindowsAncestor(sd, cfg, false) {
		t.Fatal("trusted controller path rejected for resource staging")
	}
}

func windowsLeaseFixture(t *testing.T) (Config, Request) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	if !canonicalResourceSID(user.User.Sid.String(), true) {
		t.Skip("requires a dedicated local-account SID")
	}
	base := t.TempDir()
	cfg := Config{BrokerSID: user.User.Sid.String(), ControllerSID: "S-1-5-80-1-2-3-4-5", HelperSID: "S-1-5-80-5-4-3-2-1",
		StagingParent: filepath.Join(base, "staging"), LeaseDir: filepath.Join(base, "leases"), OperatorConfigRoots: []string{filepath.Join(base, "operator")}}
	sd, err := windowsLeaseDescriptor(cfg)
	if err != nil {
		t.Fatal(err)
	}
	attrs := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: sd}
	path, _ := windows.UTF16PtrFromString(cfg.LeaseDir)
	if err := windows.CreateDirectory(path, &attrs); err != nil {
		t.Fatal(err)
	}
	req := Request{WorkspaceID: "ws-fixture", AttemptID: "attempt-fixture", WorkspaceRoot: filepath.Join(base, "workspace"), Root: filepath.Join(cfg.StagingParent, "worker"), WorkerSID: "S-1-5-21-10-20-30-1002"}
	return cfg, req
}

func TestWindowsWorkerLeasesSurviveReopenAndRejectLostInitializedState(t *testing.T) {
	cfg, req := windowsLeaseFixture(t)
	store, err := newLeaseStore(cfg)
	if err != nil {
		t.Fatal(err)
	}
	lease := RootLease{Request: req, File: FileIdentity{Device: 1, Inode: 2, Created: 3}}
	if err := store.withLocked(func(j *leaseJournal, save func() error) error {
		if err := j.reserve(lease); err != nil {
			return err
		}
		return save()
	}); err != nil {
		t.Fatal(err)
	}
	reopened, err := newLeaseStore(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := reopened.withLocked(func(j *leaseJournal, save func() error) error {
		got, err := j.active(req)
		if err != nil || got != lease {
			t.Fatal("reopen lost pending handoff")
		}
		if j.reserve(lease) == nil {
			t.Fatal("duplicate handoff adopted")
		}
		j.ready(req.Root)
		return save()
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(cfg.LeaseDir, windowsLeaseJournal)); err != nil {
		t.Fatal(err)
	}
	if _, err := newLeaseStore(cfg); !errors.Is(err, ErrLease) {
		t.Fatalf("missing initialized lease state regenerated: %v", err)
	}
}

func TestWindowsWorkerLeaseWriterSerializesIndependentInstances(t *testing.T) {
	cfg, _ := windowsLeaseFixture(t)
	a, err := newLeaseStore(cfg)
	if err != nil {
		t.Fatal(err)
	}
	b, err := newLeaseStore(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.withLocked(func(*leaseJournal, func() error) error {
		called := false
		err := b.withLocked(func(*leaseJournal, func() error) error { called = true; return nil })
		if !errors.Is(err, ErrLease) || called {
			t.Fatal("second writer entered locked journal")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}
