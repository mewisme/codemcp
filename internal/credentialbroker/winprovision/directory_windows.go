//go:build windows

package winprovision

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"

	"go.mewis.me/codemcp/internal/credentialbroker/windowsipc"
)

const directoryReadAccess = windows.FILE_LIST_DIRECTORY | windows.FILE_TRAVERSE | windows.FILE_READ_ATTRIBUTES | windows.READ_CONTROL | windows.SYNCHRONIZE

type directoryParents struct {
	handles []windows.Handle
	volume  uint32
}

func (p *directoryParents) close() {
	for i := len(p.handles) - 1; i >= 0; i-- {
		windows.CloseHandle(p.handles[i])
	}
}

func directoryInfo(handle windows.Handle) (directoryIdentity, error) {
	var info windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(handle, &info) != nil ||
		info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 ||
		info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || info.NumberOfLinks != 1 {
		return directoryIdentity{}, ErrUnsafe
	}
	id := directoryIdentity{Volume: info.VolumeSerialNumber, High: info.FileIndexHigh, Low: info.FileIndexLow,
		CreatedHigh: info.CreationTime.HighDateTime, CreatedLow: info.CreationTime.LowDateTime}
	if !id.valid() {
		return directoryIdentity{}, ErrUnsafe
	}
	return id, nil
}

func openDirectoryChild(parent windows.Handle, name string, access, disposition uint32, sd *windows.SECURITY_DESCRIPTOR) (windows.Handle, error) {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `\/:`) {
		return 0, ErrUnsafe
	}
	value, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return 0, ErrUnsafe
	}
	attributes := windows.OBJECT_ATTRIBUTES{Length: uint32(unsafe.Sizeof(windows.OBJECT_ATTRIBUTES{})),
		RootDirectory: parent, ObjectName: value, Attributes: windows.OBJ_CASE_INSENSITIVE | windows.OBJ_DONT_REPARSE,
		SecurityDescriptor: sd}
	var handle windows.Handle
	var status windows.IO_STATUS_BLOCK
	err = windows.NtCreateFile(&handle, access, &attributes, &status, nil, windows.FILE_ATTRIBUTE_NORMAL,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, disposition,
		windows.FILE_DIRECTORY_FILE|windows.FILE_OPEN_REPARSE_POINT|windows.FILE_OPEN_FOR_BACKUP_INTENT|windows.FILE_SYNCHRONOUS_IO_NONALERT, 0, 0)
	return handle, err
}

func openDirectoryParents(r Resource) (*directoryParents, error) {
	if !knownProtectedDirectory(r) {
		return nil, ErrUnsafe
	}
	root, _ := windows.UTF16PtrFromString(`C:\`)
	if windows.GetDriveType(root) != windows.DRIVE_FIXED {
		return nil, ErrUnsafe
	}
	handle, err := windows.CreateFile(root, directoryReadAccess, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil,
		windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, ErrUnsafe
	}
	p := &directoryParents{handles: []windows.Handle{handle}}
	fail := func() (*directoryParents, error) { p.close(); return nil, ErrUnsafe }
	id, err := directoryInfo(handle)
	if err != nil {
		return fail()
	}
	var fs [32]uint16
	var flags uint32
	if windows.GetVolumeInformationByHandle(handle, nil, 0, nil, nil, &flags, &fs[0], uint32(len(fs))) != nil ||
		!strings.EqualFold(windows.UTF16ToString(fs[:]), "NTFS") || flags&windows.FILE_PERSISTENT_ACLS == 0 {
		return fail()
	}
	p.volume = id.Volume
	for i, part := range strings.Split(strings.TrimPrefix(filepath.Dir(r.Name), `C:\`), `\`) {
		next, err := openDirectoryChild(p.handles[len(p.handles)-1], part, directoryReadAccess, windows.FILE_OPEN, nil)
		if err != nil {
			return fail()
		}
		p.handles = append(p.handles, next)
		id, err := directoryInfo(next)
		if err != nil || id.Volume != p.volume {
			return fail()
		}
		if i >= 1 {
			sd, err := windows.GetSecurityInfo(next, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
			system, _ := windows.StringToSid("S-1-5-18")
			admin, _ := windows.StringToSid("S-1-5-32-544")
			if err != nil || sd == nil {
				return fail()
			}
			owner, _, err := sd.Owner()
			if err != nil || owner == nil || !owner.Equals(system) && !owner.Equals(admin) ||
				!aclStrictFile(sd, []*windows.SID{system, admin}, nil) && windowsipc.VerifyPublicPolicyDescriptor(sd) != nil {
				return fail()
			}
		}
	}
	return p, nil
}

func nativeDirectoryEmpty(handle windows.Handle) (bool, error) {
	var data [4096]byte
	class := uint32(windows.FileIdBothDirectoryRestartInfo)
	dots := 0
	for i := 0; i < 3; i++ {
		clear(data[:])
		err := windows.GetFileInformationByHandleEx(handle, class, &data[0], uint32(len(data)))
		if errors.Is(err, windows.ERROR_NO_MORE_FILES) {
			return true, nil
		}
		if err != nil {
			return false, ErrUnsafe
		}
		children, count, err := directoryBufferHasChildren(data[:])
		if err != nil {
			return false, err
		}
		if children {
			return false, nil
		}
		dots += count
		if dots > 2 {
			return false, ErrUnsafe
		}
		class = windows.FileIdBothDirectoryInfo
	}
	return false, ErrUnsafe
}

func inspectNativeDirectory(ctx context.Context, r Resource) (out Observation, err error) {
	err = withInstallerFilePrivileges(ctx, func() error {
		parents, err := openDirectoryParents(r)
		if err != nil {
			return err
		}
		defer parents.close()
		out.SafeAncestors = true
		handle, err := openDirectoryChild(parents.handles[len(parents.handles)-1], filepath.Base(r.Name),
			directoryReadAccess, windows.FILE_OPEN, nil)
		if errors.Is(err, windows.STATUS_OBJECT_NAME_NOT_FOUND) {
			return nil
		}
		if err != nil {
			return ErrUnsafe
		}
		defer windows.CloseHandle(handle)
		out, err = observeDirectoryHandle(handle, r, parents.volume)
		return err
	})
	return out, err
}

func observeDirectoryHandle(handle windows.Handle, r Resource, volume uint32) (Observation, error) {
	out := Observation{Exists: true, SafeAncestors: true}
	id, err := directoryInfo(handle)
	if err != nil || id.Volume != volume {
		return out, ErrUnsafe
	}
	broker, worker, err := directoryPrincipals(r)
	if err != nil {
		return out, err
	}
	sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return out, ErrUnsafe
	}
	out.OwnerVerified, out.DescriptorVerified = secretSecurity(sd, broker, worker)
	if !out.OwnerVerified || !out.DescriptorVerified {
		return out, ErrUnsafe
	}
	out.Empty, err = nativeDirectoryEmpty(handle)
	if err != nil {
		return out, err
	}
	out.IdentityVerified = true
	out.PolicyMatched = true
	name, err := directoryOwnershipName(r, id)
	if err != nil || verifyInstallerDirectory("events") != nil {
		return out, ErrUnsafe
	}
	data, err := readApproved(filepath.Join(installerRoot, "events", name))
	if err == nil && decodeDirectoryOwnership(data, r, id) == nil {
		out.Managed = true
		out.Ownership = id.token()
	}
	return out, nil
}

func deleteEmptyDirectoryHandle(handle windows.Handle) error {
	empty, err := nativeDirectoryEmpty(handle)
	if err != nil || !empty {
		return ErrUnsafe
	}
	value := byte(1)
	return windows.SetFileInformationByHandle(handle, windows.FileDispositionInfo, &value, 1)
}

func createNativeDirectory(ctx context.Context, r Resource) error {
	if ctx == nil || !knownProtectedDirectory(r) || !permitNativeMutation(ctx, r, "create") {
		return ErrDenied
	}
	return withInstallerFilePrivileges(ctx, func() error {
		parents, err := openDirectoryParents(r)
		if err != nil {
			return err
		}
		defer parents.close()
		broker, worker, err := directoryPrincipals(r)
		if err != nil {
			return err
		}
		sd, err := windows.SecurityDescriptorFromString(fmt.Sprintf("O:%sD:P(D;;FA;;;%s)(A;;FA;;;%s)", broker, worker, broker))
		if err != nil {
			return ErrUnsafe
		}
		if owner, acl := secretSecurity(sd, broker, worker); !owner || !acl {
			return ErrUnsafe
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		handle, err := openDirectoryChild(parents.handles[len(parents.handles)-1], filepath.Base(r.Name),
			directoryReadAccess|windows.DELETE, windows.FILE_CREATE, sd)
		if err != nil {
			return err
		}
		defer windows.CloseHandle(handle)
		cleanup := func(cause error) error {
			return errors.Join(cause, deleteEmptyDirectoryHandle(handle))
		}
		id, err := directoryInfo(handle)
		if err != nil || id.Volume != parents.volume {
			return cleanup(ErrUnsafe)
		}
		body, err := encodeDirectoryOwnership(r, id)
		name, nameErr := directoryOwnershipName(r, id)
		if err != nil || nameErr != nil || verifyInstallerDirectory("events") != nil {
			return cleanup(ErrUnsafe)
		}
		if err := ctx.Err(); err != nil {
			return cleanup(err)
		}
		if err := writeImmutable(filepath.Join(installerRoot, "events", name), body); err != nil {
			return cleanup(err)
		}
		checked, err := observeDirectoryHandle(handle, r, parents.volume)
		permit, _ := ctx.Value(nativePermitKey{}).(*nativePermit)
		if err != nil || !checked.Managed || checked.Ownership != id.token() || !permit.bindCreated(r, id.token()) {
			return cleanup(ErrUnsafe)
		}
		return nil
	})
}

func directoryPrincipals(r Resource) (*windows.SID, *windows.SID, error) {
	if !knownProtectedDirectory(r) {
		return nil, nil, ErrUnsafe
	}
	broker, helper, err := protectedServiceSIDs()
	if err != nil {
		return nil, nil, err
	}
	policy, _, err := windowsipc.ReadServicePolicy()
	if err != nil {
		return nil, nil, ErrUnsafe
	}
	helperPolicy, _, err := windowsipc.ReadWorkerHelperPolicy()
	if err != nil || validateServicePolicies(policy, helperPolicy, broker.String(), helper.String()) != nil {
		return nil, nil, ErrUnsafe
	}
	worker, err := windows.StringToSid(policy.WorkerSID)
	if err != nil {
		return nil, nil, ErrUnsafe
	}
	if strings.HasPrefix(r.Name, `C:\ProgramData\CodeMCP\worker-helper\`) {
		return helper, worker, nil
	}
	return broker, worker, nil
}

func removeNativeDirectory(ctx context.Context, r Resource) error {
	if ctx == nil || ctx.Value(nativeRollbackKey{}) == nil || !knownProtectedDirectory(r) ||
		!permitNativeMutation(ctx, r, "remove") {
		return ErrDenied
	}
	return withInstallerFilePrivileges(ctx, func() error {
		parents, err := openDirectoryParents(r)
		if err != nil {
			return err
		}
		defer parents.close()
		handle, err := openDirectoryChild(parents.handles[len(parents.handles)-1], filepath.Base(r.Name),
			directoryReadAccess|windows.DELETE, windows.FILE_OPEN, nil)
		if err != nil {
			return ErrUnsafe
		}
		defer windows.CloseHandle(handle)
		state, err := observeDirectoryHandle(handle, r, parents.volume)
		permit, _ := ctx.Value(nativePermitKey{}).(*nativePermit)
		if err != nil || !state.Managed || state.Ownership != permit.ownership(r, true) || !state.Empty {
			return ErrUnsafe
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		return deleteEmptyDirectoryHandle(handle)
	})
}
