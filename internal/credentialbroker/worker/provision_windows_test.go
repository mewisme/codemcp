//go:build windows

package worker

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

type rejectingWindowsTokenSource struct{ called bool }

func (s *rejectingWindowsTokenSource) OpenWorkerToken(context.Context, Request) (windows.Token, error) {
	s.called = true
	return 0, ErrUnprovisioned
}

func TestWindowsResourceProvisionerRequiresIndependentHelperAndTokenSource(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, req := sidWorkerConfig()
	if _, err := NewWindowsResourceProvisioner(cfg, nil); !errors.Is(err, ErrUnprovisioned) {
		t.Fatalf("missing token authority: %v", err)
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	if user.User.Sid.String() == cfg.HelperSID {
		cfg.HelperSID = "S-1-5-80-4-4-4-4-4"
	}
	source := &rejectingWindowsTokenSource{}
	if _, err := NewWindowsResourceProvisioner(cfg, source); !errors.Is(err, ErrIdentity) || source.called {
		t.Fatalf("controller supplied helper authority: %v called=%v", err, source.called)
	}
	p := &WindowsResourceProvisioner{config: cfg, tokens: source}
	lease := RootLease{Request: req, File: FileIdentity{Device: 1, Inode: 2, Created: 3}}
	if err := p.ProvisionRoot(nil, lease); !errors.Is(err, ErrGrant) || source.called {
		t.Fatalf("nil context acquired worker token: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := p.ProvisionRoot(ctx, lease); !errors.Is(err, context.Canceled) || source.called {
		t.Fatalf("cancelled operation acquired worker token: %v", err)
	}
	if err := p.ProvisionRoot(context.Background(), lease); err == nil || source.called {
		t.Fatalf("unprovisioned helper acquired worker token: %v", err)
	}
}

func windowsPrivateDirectoryFixture(t *testing.T) (Config, RootLease, windows.Handle) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	cfg, req := sidWorkerConfig()
	cfg.HelperSID = user.User.Sid.String()
	if !validSIDConfig(cfg) || cfg.HelperSID == req.WorkerSID {
		t.Skip("requires a dedicated local-account SID distinct from the synthetic roles")
	}
	req.Root = filepath.Join(t.TempDir(), "private")
	sd, err := windowsResourceDescriptor(cfg.HelperSID, sealedWindowsResourceACL(cfg, req))
	if err != nil {
		t.Fatal(err)
	}
	attrs := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: sd}
	path, _ := windows.UTF16PtrFromString(req.Root)
	if err := windows.CreateDirectory(path, &attrs); err != nil {
		t.Fatal(err)
	}
	rights := uint32(workerMetadataRights | windows.FILE_LIST_DIRECTORY | windows.FILE_TRAVERSE | workerAddSubdirectory | windows.WRITE_DAC | windows.WRITE_OWNER)
	handle, err := windows.CreateFile(path, rights, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil,
		windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { windows.CloseHandle(handle) })
	file, err := windowsFileIdentity(handle, true)
	if err != nil {
		t.Fatal(err)
	}
	return cfg, RootLease{Request: req, File: file}, handle
}

func TestWindowsPrivateDirectoryPreparationRetriesAndRetainsUnknownData(t *testing.T) {
	cfg, lease, root := windowsPrivateDirectoryFixture(t)
	for range 2 {
		if err := prepareWindowsPrivateDirectories(context.Background(), cfg, lease, root); err != nil {
			t.Fatal(err)
		}
	}
	names, err := windowsWorkerDirectoryNames(context.Background(), root)
	if err != nil || len(names) != 3 {
		t.Fatalf("prepared root entries: %q %v", names, err)
	}
	unknown := filepath.Join(lease.Request.Root, "retained")
	if err := os.WriteFile(unknown, []byte("synthetic retained data"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := prepareWindowsPrivateDirectories(context.Background(), cfg, lease, root); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("foreign data accepted: %v", err)
	}
	if data, err := os.ReadFile(unknown); err != nil || string(data) != "synthetic retained data" {
		t.Fatalf("foreign data lost: %v", err)
	}
}

func TestWindowsPrivateDirectoryPreparationRejectsChangedACLAndCancellation(t *testing.T) {
	cfg, lease, root := windowsPrivateDirectoryFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := prepareWindowsPrivateDirectories(ctx, cfg, lease, root); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled preparation: %v", err)
	}
	if err := prepareWindowsPrivateDirectories(context.Background(), cfg, lease, root); err != nil {
		t.Fatal(err)
	}
	child, err := openWindowsChild(root, "home", workerMetadataRights|windows.WRITE_DAC|windows.WRITE_OWNER,
		windows.FILE_OPEN, windows.FILE_DIRECTORY_FILE, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(child)
	if err := setWindowsResourceSecurity(context.Background(), child, cfg.HelperSID, sealedWindowsResourceACL(cfg, lease.Request)); err != nil {
		t.Fatal(err)
	}
	if err := prepareWindowsPrivateDirectories(context.Background(), cfg, lease, root); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("changed child ACL adopted: %v", err)
	}
}
