//go:build windows

package worker

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

var workerAccessCheck = windows.NewLazySystemDLL("advapi32.dll").NewProc("AccessCheck")

const windowsMaximumAllowed = 0x02000000
const windowsMandatoryLabelACE = 0x11
const windowsMandatoryPolicyMask windows.ACCESS_MASK = 7
const windowsMediumIntegrity = 8192

type windowsFileGenericMapping struct {
	read, write, execute, all uint32
}

func windowsFileAccess(token windows.Token, sd *windows.SECURITY_DESCRIPTOR) (windows.ACCESS_MASK, error) {
	if token == 0 || sd == nil {
		return 0, ErrAccess
	}
	absolute, err := sd.ToAbsolute()
	if err != nil {
		return 0, ErrAccess
	}
	mapping := windowsFileGenericMapping{windows.FILE_GENERIC_READ, windows.FILE_GENERIC_WRITE, windows.FILE_GENERIC_EXECUTE, uint32(workerAllFileRights)}
	for size := uint32(1024); size <= 64*1024; {
		privileges := make([]byte, size)
		var granted windows.ACCESS_MASK
		var allowed int32
		needed := size
		ok, _, callErr := workerAccessCheck.Call(uintptr(unsafe.Pointer(absolute)), uintptr(token), windowsMaximumAllowed,
			uintptr(unsafe.Pointer(&mapping)), uintptr(unsafe.Pointer(&privileges[0])), uintptr(unsafe.Pointer(&needed)),
			uintptr(unsafe.Pointer(&granted)), uintptr(unsafe.Pointer(&allowed)))
		if ok != 0 {
			if allowed == 0 {
				return 0, nil
			}
			return granted, nil
		}
		if !errors.Is(callErr, windows.ERROR_INSUFFICIENT_BUFFER) || needed <= size || needed > 64*1024 {
			return 0, errors.Join(ErrAccess, callErr)
		}
		size = needed
	}
	return 0, ErrAccess
}

// WindowsAccessVerifier owns a query-only token snapshot. Authenticated grants
// and resource mutation remain the responsibility of the independent service.
type WindowsAccessVerifier struct {
	mu        sync.Mutex
	token     windows.Token
	config    Config
	workerSID string
	integrity uint32
}

func NewWindowsAccessVerifier(cfg Config, token windows.Token, workerSID string) (*WindowsAccessVerifier, error) {
	if validateConfigPaths(cfg) != nil || validateResourcePrincipals(cfg, Request{WorkerSID: workerSID}) != nil || token == 0 {
		return nil, ErrIdentity
	}
	if err := ValidateWindowsWorkerToken(token, workerSID, cfg.BrokerSID, cfg.ControllerSID, cfg.HelperSID); err != nil {
		return nil, err
	}
	var primary windows.Token
	if err := windows.DuplicateTokenEx(token, windows.TOKEN_QUERY|windows.TOKEN_DUPLICATE, nil, windows.SecurityIdentification, windows.TokenPrimary, &primary); err != nil {
		return nil, errors.Join(ErrIdentity, err)
	}
	defer primary.Close()
	if err := ValidateWindowsWorkerToken(primary, workerSID, cfg.BrokerSID, cfg.ControllerSID, cfg.HelperSID); err != nil {
		return nil, err
	}
	privileges, err := windowsWorkerPrivileges(primary)
	// Even a disabled traversal-bypass privilege can be re-enabled by the worker.
	if err != nil || len(privileges) != 0 {
		return nil, ErrAccess
	}
	integrity, err := windowsWorkerIntegrity(primary)
	if err != nil {
		return nil, err
	}
	var snapshot windows.Token
	if err := windows.DuplicateTokenEx(primary, windows.TOKEN_QUERY, nil, windows.SecurityIdentification, windows.TokenImpersonation, &snapshot); err != nil {
		return nil, errors.Join(ErrIdentity, err)
	}
	cfg.OperatorConfigRoots = slices.Clone(cfg.OperatorConfigRoots)
	return &WindowsAccessVerifier{token: snapshot, config: cfg, workerSID: workerSID, integrity: integrity}, nil
}

func (v *WindowsAccessVerifier) Close() error {
	if v == nil {
		return nil
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.token == 0 {
		return nil
	}
	token := v.token
	v.token = 0
	return token.Close()
}

type windowsAccessPin struct {
	handle windows.Handle
	file   FileIdentity
	sddl   string
}

func readWindowsAccessDescriptor(handle windows.Handle) (*windows.SECURITY_DESCRIPTOR, error) {
	sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.GROUP_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION|windows.LABEL_SECURITY_INFORMATION)
	if err != nil || sd == nil {
		return nil, ErrAccess
	}
	owner, _, ownerErr := sd.Owner()
	group, _, groupErr := sd.Group()
	acl, _, aclErr := sd.DACL()
	if ownerErr != nil || groupErr != nil || aclErr != nil || owner == nil || group == nil || !windowsDiscretionaryACLSupported(acl) {
		return nil, ErrAccess
	}
	return sd, nil
}

func windowsDiscretionaryACLSupported(acl *windows.ACL) bool {
	if acl == nil {
		return false
	}
	for i := uint32(0); i < uint32(acl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(acl, i, &ace) != nil || ace == nil ||
			(ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE && ace.Header.AceType != windows.ACCESS_DENIED_ACE_TYPE) {
			return false
		}
	}
	return true
}

// AccessCheck proves discretionary access. Reject positive attestations across
// an integrity boundary, including the implicit medium label on unlabeled files.
func windowsDescriptorIntegrity(sd *windows.SECURITY_DESCRIPTOR, workerIntegrity uint32) bool {
	if sd == nil {
		return false
	}
	acl, _, err := sd.SACL()
	if err != nil && !errors.Is(err, windows.ERROR_OBJECT_NOT_FOUND) {
		return false
	}
	level := uint32(windowsMediumIntegrity)
	found := false
	if acl != nil {
		for i := uint32(0); i < uint32(acl.AceCount); i++ {
			var ace *windows.ACCESS_ALLOWED_ACE
			if windows.GetAce(acl, i, &ace) != nil || ace == nil || ace.Header.AceType != windowsMandatoryLabelACE ||
				ace.Header.AceSize < uint16(unsafe.Offsetof(windows.ACCESS_ALLOWED_ACE{}.SidStart)+8) || ace.Mask & ^windowsMandatoryPolicyMask != 0 {
				return false
			}
			if ace.Header.AceFlags&windows.INHERIT_ONLY_ACE != 0 {
				continue
			}
			sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
			if found || !sid.IsValid() || sid.SubAuthorityCount() != 1 || !strings.HasPrefix(sid.String(), "S-1-16-") {
				return false
			}
			found = true
			level = sid.SubAuthority(0)
		}
	}
	return level <= workerIntegrity
}

func (v *WindowsAccessVerifier) InspectWorkerAccess(ctx context.Context, lease RootLease, roots []string) (AccessReport, error) {
	if v == nil {
		return AccessReport{}, ErrUnprovisioned
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return AccessReport{}, err
	}
	if v.token == 0 || lease.Request.WorkerSID != v.workerSID || !slices.Equal(roots, v.config.OperatorConfigRoots) {
		return AccessReport{}, ErrAccess
	}
	if _, err := ResourceGrantScope(v.config, lease, OperationVerify); err != nil {
		return AccessReport{}, err
	}
	root, err := openWindowsDirectory(lease.Request.Root, v.config)
	if err != nil {
		return AccessReport{}, err
	}
	dirs := []*windowsDirectory{root}
	defer func() {
		for i := len(dirs) - 1; i >= 0; i-- {
			dirs[i].close()
		}
	}()
	if root.file != lease.File || verifyStagingBoundary(v.config) != nil {
		return AccessReport{}, ErrLease
	}
	var pins []windowsAccessPin
	inspect := func(dir *windowsDirectory, traverse, protected bool) (*windows.SECURITY_DESCRIPTOR, windows.ACCESS_MASK, error) {
		var final *windows.SECURITY_DESCRIPTOR
		var mask windows.ACCESS_MASK
		for i, handle := range dir.handles {
			file, err := windowsFileIdentity(handle, true)
			if err != nil {
				return nil, 0, err
			}
			sd, err := readWindowsAccessDescriptor(handle)
			if err != nil {
				return nil, 0, err
			}
			mask, err = windowsFileAccess(v.token, sd)
			if err != nil || traverse && (mask&windows.FILE_TRAVERSE == 0 || !windowsDescriptorIntegrity(sd, v.integrity)) {
				return nil, 0, ErrAccess
			}
			if protected && i < len(dir.handles)-1 && mask&(windows.WRITE_DAC|windows.WRITE_OWNER|windows.DELETE|workerFileDeleteChild) != 0 {
				return nil, 0, ErrAccess
			}
			pins = append(pins, windowsAccessPin{handle, file, sd.String()})
			final = sd
		}
		return final, mask, nil
	}
	report := AccessReport{WorkerSID: v.workerSID, File: lease.File, WorkspaceRoot: lease.Request.WorkspaceRoot}
	for _, path := range expectedDirectories(lease.Request.Root) {
		if err := ctx.Err(); err != nil {
			return AccessReport{}, err
		}
		dir := root
		if path != lease.Request.Root {
			rel, err := filepath.Rel(lease.Request.Root, path)
			if err != nil {
				return AccessReport{}, ErrUnsafePath
			}
			dir = &windowsDirectory{}
			dirs = append(dirs, dir)
			parent := root.handle()
			for _, name := range strings.Split(rel, `\`) {
				handle, err := openWindowsChild(parent, name, workerMetadataRights, windows.FILE_OPEN, windows.FILE_DIRECTORY_FILE, nil)
				if err != nil {
					return AccessReport{}, ErrUnsafePath
				}
				dir.handles = append(dir.handles, handle)
				parent = handle
			}
		}
		sd, mask, err := inspect(dir, true, false)
		if err != nil || !windowsDescriptorMatches(sd, v.config.HelperSID, preparedWindowsResourceACL(v.config, lease.Request)) ||
			mask&windows.ACCESS_MASK(windows.FILE_LIST_DIRECTORY|workerAddFile|workerAddSubdirectory|windows.FILE_TRAVERSE|workerFileDeleteChild) !=
				windows.ACCESS_MASK(windows.FILE_LIST_DIRECTORY|workerAddFile|workerAddSubdirectory|windows.FILE_TRAVERSE|workerFileDeleteChild) {
			return AccessReport{}, ErrAccess
		}
		report.Directories = append(report.Directories, DirectoryEvidence{Path: path, OwnerSID: v.config.HelperSID, ACLVerified: true, Directory: true})
	}
	for _, path := range append([]string{lease.Request.WorkspaceRoot}, roots...) {
		if err := ctx.Err(); err != nil {
			return AccessReport{}, err
		}
		dir, err := openWindowsDirectory(path, v.config)
		if err != nil {
			return AccessReport{}, err
		}
		dirs = append(dirs, dir)
		_, mask, err := inspect(dir, path == lease.Request.WorkspaceRoot, path != lease.Request.WorkspaceRoot)
		if err != nil {
			return AccessReport{}, err
		}
		if path == lease.Request.WorkspaceRoot {
			report.WorkspaceAccessible = mask&windows.FILE_TRAVERSE != 0
			continue
		}
		report.OperatorRoots = append(report.OperatorRoots, windowsDeniedAccess(path, mask))
	}
	for _, pin := range pins {
		if err := ctx.Err(); err != nil {
			return AccessReport{}, err
		}
		file, err := windowsFileIdentity(pin.handle, true)
		sd, sdErr := readWindowsAccessDescriptor(pin.handle)
		if err != nil || sdErr != nil || file != pin.file || sd.String() != pin.sddl {
			return AccessReport{}, ErrAccess
		}
	}
	if err := validateAccessReport(v.config, lease, report); err != nil {
		return AccessReport{}, err
	}
	return report, nil
}

func windowsDeniedAccess(path string, mask windows.ACCESS_MASK) DeniedPathEvidence {
	return DeniedPathEvidence{Path: path,
		DeniedRead:     mask&(windows.FILE_LIST_DIRECTORY|windows.FILE_READ_EA|windows.FILE_READ_ATTRIBUTES) == 0,
		DeniedWrite:    mask&(workerAddFile|workerAddSubdirectory|windows.FILE_WRITE_EA|windows.FILE_WRITE_ATTRIBUTES|workerFileDeleteChild|windows.DELETE|windows.WRITE_DAC|windows.WRITE_OWNER) == 0,
		DeniedTraverse: mask&windows.FILE_TRAVERSE == 0}
}
