//go:build windows

package windowsipc

import (
	"fmt"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const keyReaderRights = 0x00120089

func keyPath(path string) (string, error) {
	clean := filepath.Clean(path)
	volume := filepath.VolumeName(clean)
	if len(volume) != 2 || volume[1] != ':' || !filepath.IsAbs(clean) || clean == volume+`\` || len(clean) > 240 ||
		strings.ContainsAny(clean[2:], `:*?"<>|`) || strings.HasPrefix(clean, `\\`) {
		return "", ErrDenied
	}
	root, err := windows.UTF16PtrFromString(volume + `\`)
	if err != nil || windows.GetDriveType(root) != windows.DRIVE_FIXED {
		return "", ErrDenied
	}
	return clean, nil
}

func verifyLocalParents(file string) error {
	for parent := filepath.Dir(file); len(filepath.VolumeName(parent)) == 2 && parent != filepath.VolumeName(parent)+`\`; parent = filepath.Dir(parent) {
		name, err := windows.UTF16PtrFromString(parent)
		if err != nil {
			return ErrDenied
		}
		h, err := windows.CreateFile(name, windows.FILE_READ_ATTRIBUTES, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
		if err != nil {
			return ErrDenied
		}
		var info windows.ByHandleFileInformation
		err = windows.GetFileInformationByHandle(h, &info)
		windows.CloseHandle(h)
		if err != nil || info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return ErrDenied
		}
	}
	return nil
}

func keyDescriptor(p principals) (*windows.SECURITY_DESCRIPTOR, error) {
	if p.broker == nil || p.controller == nil || p.worker == nil || p.broker.Equals(p.controller) || p.broker.Equals(p.worker) || p.controller.Equals(p.worker) {
		return nil, ErrDenied
	}
	sd, err := windows.SecurityDescriptorFromString(fmt.Sprintf("O:%sD:P(D;;GA;;;%s)(A;;GA;;;%s)(A;;0x%08X;;;%s)", p.broker, p.worker, p.broker, keyReaderRights, p.controller))
	if err != nil || verifyKeyDescriptor(sd, p) != nil {
		return nil, ErrDenied
	}
	return sd, nil
}

func verifyKeyDescriptor(sd *windows.SECURITY_DESCRIPTOR, p principals) error {
	return verifyKeyDescriptorRights(sd, p, windows.GENERIC_ALL)
}

func verifyKeyFileDescriptor(sd *windows.SECURITY_DESCRIPTOR, p principals) error {
	return verifyKeyDescriptorRights(sd, p, fileAllAccessRights)
}

func verifyKeyDescriptorRights(sd *windows.SECURITY_DESCRIPTOR, p principals, brokerRights windows.ACCESS_MASK) error {
	if sd == nil || keyReaderRights&0x001F0000 != 0x00120000 || keyReaderRights&0x6 != 0 {
		return ErrDenied
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil || !owner.Equals(p.broker) {
		return ErrDenied
	}
	control, _, err := sd.Control()
	if err != nil || control&windows.SE_DACL_PROTECTED == 0 {
		return ErrDenied
	}
	acl, _, err := sd.DACL()
	if err != nil || acl == nil || acl.AceCount != 3 {
		return ErrDenied
	}
	for i, want := range []struct {
		sid  *windows.SID
		mask windows.ACCESS_MASK
		kind byte
	}{{p.worker, brokerRights, windows.ACCESS_DENIED_ACE_TYPE}, {p.broker, brokerRights, windows.ACCESS_ALLOWED_ACE_TYPE}, {p.controller, keyReaderRights, windows.ACCESS_ALLOWED_ACE_TYPE}} {
		var ace *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(acl, uint32(i), &ace) != nil || ace == nil || ace.Header.AceType != want.kind || ace.Mask != want.mask || !(*windows.SID)(unsafe.Pointer(&ace.SidStart)).Equals(want.sid) {
			return ErrDenied
		}
	}
	return nil
}

// LoadKey reads an operator-preprovisioned exact 32-byte key from a pinned,
// non-reparse local file; it never accepts key material via argv or environment.
func LoadKey(cfg Config, filename string) ([]byte, error) {
	file, err := keyPath(filename)
	if err != nil {
		return nil, ErrDenied
	}
	p, err := identities(Config{ServiceName: cfg.ServiceName, PipeName: cfg.PipeName, BrokerSID: cfg.BrokerSID, ControllerSID: cfg.ControllerSID, WorkerSID: cfg.WorkerSID, Scope: cfg.Scope, Key: make([]byte, 32)})
	if err != nil {
		return nil, ErrDenied
	}
	if ensureCurrentSID(p.broker) != nil && ensureCurrentSID(p.controller) != nil {
		return nil, ErrDenied
	}
	if verifyLocalParents(file) != nil {
		return nil, ErrDenied
	}
	name, err := windows.UTF16PtrFromString(file)
	if err != nil {
		return nil, ErrDenied
	}
	h, err := windows.CreateFile(name, windows.FILE_READ_DATA|windows.FILE_READ_ATTRIBUTES|windows.READ_CONTROL, 0, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, ErrDenied
	}
	defer windows.CloseHandle(h)
	var before, after windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(h, &before) != nil || before.FileAttributes&(windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0 || before.FileSizeHigh != 0 || before.FileSizeLow != 32 {
		return nil, ErrDenied
	}
	sd, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil || verifyKeyFileDescriptor(sd, p) != nil {
		return nil, ErrDenied
	}
	key := make([]byte, 32)
	var n uint32
	if windows.ReadFile(h, key, &n, nil) != nil || n != 32 || windows.GetFileInformationByHandle(h, &after) != nil || before.VolumeSerialNumber != after.VolumeSerialNumber || before.FileIndexHigh != after.FileIndexHigh || before.FileIndexLow != after.FileIndexLow || before.FileSizeLow != after.FileSizeLow {
		clear(key)
		return nil, ErrDenied
	}
	return key, nil
}
