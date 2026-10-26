//go:build windows

package windowsipc

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsPinnedKeyDescriptorRejectsUnexpectedRights(t *testing.T) {
	p, err := identities(fixture())
	if err != nil {
		t.Fatal(err)
	}
	sd, err := keyDescriptor(p)
	if err != nil || verifyKeyDescriptor(sd, p) != nil {
		t.Fatal("pinned key descriptor invalid")
	}
	base := fmt.Sprintf("O:%sD:P", p.broker)
	worker := fmt.Sprintf("(D;;GA;;;%s)", p.worker)
	broker := fmt.Sprintf("(A;;GA;;;%s)", p.broker)
	reader := fmt.Sprintf("(A;;0x%08X;;;%s)", keyReaderRights, p.controller)
	for label, spec := range map[string]string{
		"missing deny":         base + broker + reader,
		"worker gets read":     base + worker + broker + reader + fmt.Sprintf("(A;;GR;;;%s)", p.worker),
		"controller can write": base + worker + broker + fmt.Sprintf("(A;;GA;;;%s)", p.controller),
		"unprotected":          fmt.Sprintf("O:%sD:", p.broker) + worker + broker + reader,
		"everyone":             base + worker + broker + reader + "(A;;GR;;;WD)",
		"wrong owner":          fmt.Sprintf("O:%sD:P", p.controller) + worker + broker + reader,
	} {
		t.Run(label, func(t *testing.T) {
			other, err := windows.SecurityDescriptorFromString(spec)
			if err != nil {
				t.Fatal(err)
			}
			if !errors.Is(verifyKeyDescriptor(other, p), ErrDenied) {
				t.Fatal("unsafe key ACL accepted")
			}
		})
	}
}

func TestWindowsPinnedKeyLoaderUsesVerifiedHandle(t *testing.T) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	cfg := fixture()
	cfg.BrokerSID = user.User.Sid.String()
	cfg.ControllerSID = "S-1-5-19"
	cfg.WorkerSID = "S-1-5-20"
	if cfg.BrokerSID == cfg.ControllerSID || cfg.BrokerSID == cfg.WorkerSID {
		t.Skip("test account overlaps synthetic controller or worker")
	}
	p, err := identities(cfg)
	if err != nil {
		t.Fatal(err)
	}
	sd, err := keyDescriptor(p)
	if err != nil {
		t.Fatal(err)
	}
	acl, _, err := sd.DACL()
	if err != nil {
		t.Fatal(err)
	}
	filename := filepath.Join(t.TempDir(), "preprovisioned.key")
	want := bytes.Repeat([]byte{0x63}, 32)
	if err := os.WriteFile(filename, want, 0600); err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(filename, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, p.broker, nil, acl, nil); err != nil {
		t.Skipf("cannot provision isolated test ACL: %v", err)
	}
	got, err := LoadKey(cfg, filename)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("pinned preprovisioned key not loaded: %v", err)
	}
	clear(got)
	if err := windows.SetNamedSecurityInfo(filename, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.UNPROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil); err != nil {
		t.Skipf("cannot reset isolated test ACL: %v", err)
	}
	if key, err := LoadKey(cfg, filename); key != nil || !errors.Is(err, ErrDenied) {
		t.Fatalf("unprotected key ACL accepted: %v", err)
	}
}

func TestWindowsKeyLoaderRejectsUnprovisionedFiles(t *testing.T) {
	cfg := fixture()
	for _, path := range []string{"", `\\server\share\key`, `C:\key:stream`, `C:\`, filepath.Join(t.TempDir(), "missing-key")} {
		if key, err := LoadKey(cfg, path); key != nil || !errors.Is(err, ErrDenied) {
			t.Fatalf("unexpectedly loaded key from disallowed location: %v", err)
		}
	}
}
