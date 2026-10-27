//go:build windows

package worker

import (
	"fmt"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const workerMetadataRights = windows.FILE_READ_ATTRIBUTES | windows.READ_CONTROL | windows.SYNCHRONIZE
const workerAllFileRights windows.ACCESS_MASK = 0x001f01ff
const workerHelperReadRights = windows.FILE_GENERIC_READ | windows.FILE_GENERIC_EXECUTE
const workerFileDeleteChild = 0x40
const workerAddFile = 0x02
const workerAddSubdirectory = 0x04

type windowsDirectory struct {
	handles []windows.Handle
	file    FileIdentity
}

func (d *windowsDirectory) close() {
	if d != nil {
		for i := len(d.handles) - 1; i >= 0; i-- {
			windows.CloseHandle(d.handles[i])
		}
	}
}
func (d *windowsDirectory) handle() windows.Handle { return d.handles[len(d.handles)-1] }

func nativeWorkerPath(path string) bool {
	if !canonicalPath(path) || len(path) > 240 || len(filepath.VolumeName(path)) != 2 || len(path) < 4 || path[1] != ':' || path[2] != '\\' || strings.ContainsRune(path, '/') {
		return false
	}
	for _, name := range strings.Split(path[3:], `\`) {
		if !nativeWorkerName(name) {
			return false
		}
	}
	return true
}

func nativeWorkerName(name string) bool {
	if name == "" || name == "." || name == ".." || strings.TrimRight(name, " .") != name || strings.ContainsAny(name, `\/:*?"<>|`) {
		return false
	}
	for _, r := range name {
		if r < 32 || r == 127 {
			return false
		}
	}
	base, _, _ := strings.Cut(strings.ToUpper(name), ".")
	if base == "CON" || base == "PRN" || base == "AUX" || base == "NUL" || len(base) == 4 && (strings.HasPrefix(base, "COM") || strings.HasPrefix(base, "LPT")) && base[3] >= '1' && base[3] <= '9' {
		return false
	}
	return true
}

func windowsFileIdentity(handle windows.Handle, directory bool) (FileIdentity, error) {
	var st windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(handle, &st) != nil || st.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 ||
		(st.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0) != directory || st.NumberOfLinks != 1 {
		return FileIdentity{}, ErrUnsafePath
	}
	file := FileIdentity{Device: uint64(st.VolumeSerialNumber), Inode: uint64(st.FileIndexHigh)<<32 | uint64(st.FileIndexLow), Created: uint64(st.CreationTime.HighDateTime)<<32 | uint64(st.CreationTime.LowDateTime)}
	if file.Device == 0 || file.Inode == 0 || file.Created == 0 {
		return FileIdentity{}, ErrUnsafePath
	}
	return file, nil
}

func openWindowsChild(parent windows.Handle, name string, rights, disposition, kind uint32, sd *windows.SECURITY_DESCRIPTOR) (windows.Handle, error) {
	if !nativeWorkerName(name) {
		return 0, ErrUnsafePath
	}
	value, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return 0, ErrUnsafePath
	}
	attrs := windows.OBJECT_ATTRIBUTES{Length: uint32(unsafe.Sizeof(windows.OBJECT_ATTRIBUTES{})), RootDirectory: parent, ObjectName: value,
		Attributes: windows.OBJ_CASE_INSENSITIVE | windows.OBJ_DONT_REPARSE, SecurityDescriptor: sd}
	var handle windows.Handle
	var status windows.IO_STATUS_BLOCK
	err = windows.NtCreateFile(&handle, rights, &attrs, &status, nil, windows.FILE_ATTRIBUTE_NORMAL, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE,
		disposition, kind|windows.FILE_OPEN_REPARSE_POINT|windows.FILE_SYNCHRONOUS_IO_NONALERT, 0, 0)
	if err != nil {
		return 0, err
	}
	return handle, nil
}

func trustedWindowsAncestor(sd *windows.SECURITY_DESCRIPTOR, cfg Config, private bool) bool {
	if sd == nil {
		return false
	}
	trusted := map[string]bool{"S-1-5-18": true, "S-1-5-32-544": true, cfg.BrokerSID: true, cfg.ControllerSID: true, cfg.HelperSID: true,
		"S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464": true}
	if private {
		delete(trusted, cfg.ControllerSID)
		delete(trusted, cfg.HelperSID)
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil || !trusted[owner.String()] {
		return false
	}
	acl, _, err := sd.DACL()
	if err != nil || acl == nil {
		return false
	}
	for i := uint32(0); i < uint32(acl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(acl, i, &ace) != nil || ace == nil {
			return false
		}
		if ace.Header.AceFlags&windows.INHERIT_ONLY_ACE != 0 {
			continue
		}
		if ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			continue
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			return false
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		if !trusted[sid.String()] && ace.Mask&(windows.GENERIC_ALL|windows.WRITE_DAC|windows.WRITE_OWNER|windows.DELETE|workerFileDeleteChild) != 0 {
			return false
		}
	}
	return true
}

func openWindowsDirectory(path string, cfg Config) (*windowsDirectory, error) {
	return openWindowsDirectoryPolicy(path, cfg, false)
}

func openWindowsDirectoryPolicy(path string, cfg Config, private bool) (*windowsDirectory, error) {
	if !validSIDConfig(cfg) || !nativeWorkerPath(path) {
		return nil, ErrUnsafePath
	}
	root, _ := windows.UTF16PtrFromString(path[:3])
	if windows.GetDriveType(root) != windows.DRIVE_FIXED {
		return nil, ErrUnsafePath
	}
	handle, err := windows.CreateFile(root, workerMetadataRights|windows.FILE_TRAVERSE, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, ErrUnsafePath
	}
	d := &windowsDirectory{handles: []windows.Handle{handle}}
	fail := func() (*windowsDirectory, error) { d.close(); return nil, ErrUnsafePath }
	file, err := windowsFileIdentity(handle, true)
	if err != nil {
		return fail()
	}
	var fs [32]uint16
	var flags uint32
	if windows.GetVolumeInformationByHandle(handle, nil, 0, nil, nil, &flags, &fs[0], uint32(len(fs))) != nil ||
		!strings.EqualFold(windows.UTF16ToString(fs[:]), "NTFS") || flags&windows.FILE_PERSISTENT_ACLS == 0 {
		return fail()
	}
	parts := strings.Split(path[3:], `\`)
	for i, name := range parts {
		sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
		if err != nil || !trustedWindowsAncestor(sd, cfg, private) {
			return fail()
		}
		rights := uint32(workerMetadataRights)
		if i < len(parts)-1 {
			rights |= windows.FILE_TRAVERSE
		}
		handle, err = openWindowsChild(handle, name, rights, windows.FILE_OPEN, windows.FILE_DIRECTORY_FILE, nil)
		if err != nil {
			return fail()
		}
		d.handles = append(d.handles, handle)
		next, err := windowsFileIdentity(handle, true)
		if err != nil || next.Device != file.Device {
			return fail()
		}
		d.file = next
	}
	return d, nil
}

func windowsDescriptorMatches(sd *windows.SECURITY_DESCRIPTOR, owner string, entries []windowsACE) bool {
	if sd == nil {
		return false
	}
	sid, _, err := sd.Owner()
	if err != nil || sid == nil || sid.String() != owner {
		return false
	}
	control, _, err := sd.Control()
	if err != nil || control&windows.SE_DACL_PROTECTED == 0 {
		return false
	}
	acl, _, err := sd.DACL()
	if err != nil || acl == nil || int(acl.AceCount) != len(entries) {
		return false
	}
	for i, want := range entries {
		var ace *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(acl, uint32(i), &ace) != nil || ace == nil || ace.Header.AceType != want.kind || ace.Header.AceFlags != 0 ||
			ace.Mask != want.rights || (*windows.SID)(unsafe.Pointer(&ace.SidStart)).String() != want.sid {
			return false
		}
	}
	return true
}

type windowsACE struct {
	sid    string
	rights windows.ACCESS_MASK
	kind   byte
}

func windowsLeaseDescriptor(cfg Config) (*windows.SECURITY_DESCRIPTOR, error) {
	sd, err := windows.SecurityDescriptorFromString(fmt.Sprintf("O:%sD:P(A;;FA;;;%s)(A;;0x%08X;;;%s)", cfg.BrokerSID, cfg.BrokerSID, workerHelperReadRights, cfg.HelperSID))
	if err != nil {
		return nil, ErrIdentity
	}
	return sd, nil
}

func verifyWindowsLeaseDescriptor(handle windows.Handle, cfg Config) error {
	sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil || !windowsDescriptorMatches(sd, cfg.BrokerSID, []windowsACE{{cfg.BrokerSID, workerAllFileRights, windows.ACCESS_ALLOWED_ACE_TYPE}, {cfg.HelperSID, workerHelperReadRights, windows.ACCESS_ALLOWED_ACE_TYPE}}) {
		return ErrLease
	}
	return nil
}
