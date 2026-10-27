//go:build windows

package windowsipc

import (
	"context"
	"io"
	"os"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const policyReadRights windows.ACCESS_MASK = 0x00120089

func VerifyPublicPolicyDescriptor(sd *windows.SECURITY_DESCRIPTOR) error {
	return verifyPublicDescriptor(sd, policyReadRights, windows.GENERIC_READ)
}

func VerifyPublicExecutableDescriptor(sd *windows.SECURITY_DESCRIPTOR) error {
	return verifyPublicDescriptor(sd, windows.FILE_GENERIC_READ|windows.FILE_GENERIC_EXECUTE, windows.GENERIC_READ|windows.GENERIC_EXECUTE)
}

func verifyPublicDescriptor(sd *windows.SECURITY_DESCRIPTOR, readRights, genericRights windows.ACCESS_MASK) error {
	if sd == nil {
		return ErrDenied
	}
	system, _ := windows.StringToSid("S-1-5-18")
	admin, _ := windows.StringToSid("S-1-5-32-544")
	everyone, _ := windows.StringToSid("S-1-1-0")
	owner, _, err := sd.Owner()
	if err != nil || owner == nil || !owner.Equals(system) && !owner.Equals(admin) {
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
	seen := map[string]bool{}
	for i := uint32(0); i < uint32(acl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(acl, i, &ace) != nil || ace == nil || ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE || ace.Header.AceFlags != 0 {
			return ErrDenied
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		if seen[sid.String()] {
			return ErrDenied
		}
		seen[sid.String()] = true
		switch {
		case sid.Equals(system), sid.Equals(admin):
			if ace.Mask != windows.GENERIC_ALL && ace.Mask != fileAllAccessRights {
				return ErrDenied
			}
		case sid.Equals(everyone):
			if ace.Mask != genericRights && ace.Mask != readRights {
				return ErrDenied
			}
		default:
			return ErrDenied
		}
	}
	if !seen[system.String()] || !seen[admin.String()] || !seen[everyone.String()] {
		return ErrDenied
	}
	return nil
}

func ReadServicePolicy() (ServicePolicy, string, error) {
	return readServicePolicy(ServicePolicyPath)
}

func ReadWorkerHelperPolicy() (ServicePolicy, string, error) {
	return readServicePolicy(WorkerHelperPolicyPath)
}

func readServicePolicy(path string) (ServicePolicy, string, error) {
	var none ServicePolicy
	var policyFile, serviceName string
	switch path {
	case ServicePolicyPath:
		policyFile, serviceName = "broker-service.json", BrokerServiceName
	case WorkerHelperPolicyPath:
		policyFile, serviceName = "worker-helper-service.json", WorkerHelperServiceName
	default:
		return none, "", ErrDenied
	}
	root, _ := windows.UTF16PtrFromString(`C:\`)
	if windows.GetDriveType(root) != windows.DRIVE_FIXED {
		return none, "", ErrDenied
	}
	handle, err := windows.CreateFile(root, windows.FILE_TRAVERSE|windows.FILE_READ_ATTRIBUTES|windows.READ_CONTROL|windows.SYNCHRONIZE,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return none, "", ErrDenied
	}
	handles := []windows.Handle{handle}
	defer func() {
		for i := len(handles) - 1; i >= 0; i-- {
			windows.CloseHandle(handles[i])
		}
	}()
	var base windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(handle, &base) != nil || base.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return none, "", ErrDenied
	}
	var fs [32]uint16
	var flags uint32
	if windows.GetVolumeInformationByHandle(handle, nil, 0, nil, nil, &flags, &fs[0], uint32(len(fs))) != nil ||
		!strings.EqualFold(windows.UTF16ToString(fs[:]), "NTFS") || flags&windows.FILE_PERSISTENT_ACLS == 0 {
		return none, "", ErrDenied
	}
	for _, part := range []string{"ProgramData", "CodeMCP", policyFile} {
		last := part == policyFile
		value, _ := windows.NewNTUnicodeString(part)
		attributes := windows.OBJECT_ATTRIBUTES{Length: uint32(unsafe.Sizeof(windows.OBJECT_ATTRIBUTES{})), RootDirectory: handle,
			ObjectName: value, Attributes: windows.OBJ_CASE_INSENSITIVE | windows.OBJ_DONT_REPARSE}
		options := uint32(windows.FILE_OPEN_REPARSE_POINT | windows.FILE_SYNCHRONOUS_IO_NONALERT)
		access := uint32(windows.FILE_READ_ATTRIBUTES | windows.READ_CONTROL | windows.SYNCHRONIZE | windows.FILE_TRAVERSE)
		if last {
			options |= windows.FILE_NON_DIRECTORY_FILE
			access = windows.FILE_GENERIC_READ
		} else {
			options |= windows.FILE_DIRECTORY_FILE
		}
		var next windows.Handle
		var status windows.IO_STATUS_BLOCK
		if windows.NtCreateFile(&next, access, &attributes, &status, nil, windows.FILE_ATTRIBUTE_NORMAL,
			windows.FILE_SHARE_READ, windows.FILE_OPEN, options, 0, 0) != nil {
			return none, "", ErrDenied
		}
		handles = append(handles, next)
		handle = next
		var info windows.ByHandleFileInformation
		if windows.GetFileInformationByHandle(handle, &info) != nil || info.VolumeSerialNumber != base.VolumeSerialNumber ||
			info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 ||
			!last && info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 ||
			last && (info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 || info.NumberOfLinks != 1 ||
				info.FileSizeHigh != 0 || info.FileSizeLow == 0 || info.FileSizeLow > ServicePolicyMaxBytes) {
			return none, "", ErrDenied
		}
		if part != "ProgramData" {
			sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
			if err != nil || VerifyPublicPolicyDescriptor(sd) != nil {
				return none, "", ErrDenied
			}
		}
	}
	file := os.NewFile(uintptr(handle), "protected-windows-broker-policy")
	handles = handles[:len(handles)-1]
	defer file.Close()
	var before, after windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(handle, &before) != nil {
		return none, "", ErrDenied
	}
	data, err := io.ReadAll(io.LimitReader(file, ServicePolicyMaxBytes+1))
	if err != nil || uint32(len(data)) != before.FileSizeLow || windows.GetFileInformationByHandle(handle, &after) != nil ||
		before.VolumeSerialNumber != after.VolumeSerialNumber || before.FileIndexHigh != after.FileIndexHigh ||
		before.FileIndexLow != after.FileIndexLow || before.FileSizeHigh != after.FileSizeHigh ||
		before.FileSizeLow != after.FileSizeLow || before.CreationTime != after.CreationTime || before.LastWriteTime != after.LastWriteTime ||
		before.NumberOfLinks != after.NumberOfLinks || before.FileAttributes != after.FileAttributes {
		return none, "", ErrDenied
	}
	policy, err := DecodeServicePolicy(data)
	if err != nil || policy.ServiceName != serviceName {
		return none, "", ErrDenied
	}
	return policy, ServicePolicyDigest(data), err
}

func ServeServicePolicy(ctx context.Context, path string) error {
	if ctx == nil || ctx.Err() != nil || path != ServicePolicyPath {
		return ErrDenied
	}
	return serveInstalledPolicy(ctx, path)
}

func ServeWorkerHelperPolicy(ctx context.Context, path string) error {
	if ctx == nil || ctx.Err() != nil || path != WorkerHelperPolicyPath {
		return ErrDenied
	}
	return serveInstalledPolicy(ctx, path)
}

func serveInstalledPolicy(ctx context.Context, path string) error {
	policy, _, err := readServicePolicy(path)
	if err != nil {
		return err
	}
	cfg := policy.Config()
	key, err := LoadKey(cfg, policy.KeyFile)
	if err != nil {
		return err
	}
	defer clear(key)
	cfg.Key = key
	return RunService(ctx, cfg)
}
