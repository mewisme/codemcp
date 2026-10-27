//go:build windows

package worker

import (
	"errors"
	"path/filepath"

	"golang.org/x/sys/windows"
)

func verifyStagingBoundary(cfg Config) error {
	dir, err := openWindowsDirectory(cfg.StagingParent, cfg)
	if err != nil {
		return err
	}
	defer dir.close()
	sd, err := windows.GetSecurityInfo(dir.handle(), windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	controllerRights := windows.ACCESS_MASK(workerMetadataRights | workerAddSubdirectory | windows.FILE_TRAVERSE)
	if err != nil || !windowsDescriptorMatches(sd, cfg.HelperSID, []windowsACE{{cfg.HelperSID, workerAllFileRights, windows.ACCESS_ALLOWED_ACE_TYPE},
		{cfg.ControllerSID, controllerRights, windows.ACCESS_ALLOWED_ACE_TYPE}, {cfg.BrokerSID, workerMetadataRights | windows.FILE_TRAVERSE, windows.ACCESS_ALLOWED_ACE_TYPE},
		{"S-1-1-0", windows.FILE_TRAVERSE, windows.ACCESS_ALLOWED_ACE_TYPE}}) {
		return ErrUnsafePath
	}
	return nil
}

func inspectWindowsResourceRoot(root string, cfg Config, req Request, prepared bool) (FileIdentity, error) {
	if validateRequest(cfg, req) != nil || root != req.Root || verifyStagingBoundary(cfg) != nil {
		return FileIdentity{}, ErrUnsafePath
	}
	dir, err := openWindowsDirectory(root, cfg)
	if err != nil {
		return FileIdentity{}, err
	}
	defer dir.close()
	sd, err := windows.GetSecurityInfo(dir.handle(), windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	owner := cfg.ControllerSID
	entries := controllerWindowsResourceACL(cfg, req)
	if prepared {
		owner = cfg.HelperSID
		entries = preparedWindowsResourceACL(cfg, req)
	}
	if err != nil || !windowsDescriptorMatches(sd, owner, entries) {
		return FileIdentity{}, ErrUnsafePath
	}
	return dir.file, nil
}

func controllerWindowsResourceACL(cfg Config, req Request) []windowsACE {
	return []windowsACE{{req.WorkerSID, workerAllFileRights, windows.ACCESS_DENIED_ACE_TYPE}, {cfg.HelperSID, workerAllFileRights, windows.ACCESS_ALLOWED_ACE_TYPE},
		{cfg.ControllerSID, workerAllFileRights, windows.ACCESS_ALLOWED_ACE_TYPE}, {cfg.BrokerSID, workerMetadataRights, windows.ACCESS_ALLOWED_ACE_TYPE}}
}

func preparedWindowsResourceACL(cfg Config, req Request) []windowsACE {
	modify := windows.ACCESS_MASK((windows.FILE_GENERIC_READ | windows.FILE_GENERIC_WRITE | windows.FILE_GENERIC_EXECUTE | workerFileDeleteChild) &^ windows.FILE_WRITE_ATTRIBUTES)
	return []windowsACE{{cfg.HelperSID, workerAllFileRights, windows.ACCESS_ALLOWED_ACE_TYPE}, {req.WorkerSID, modify, windows.ACCESS_ALLOWED_ACE_TYPE},
		{cfg.BrokerSID, workerMetadataRights, windows.ACCESS_ALLOWED_ACE_TYPE}, {"S-1-3-4", windows.READ_CONTROL, windows.ACCESS_ALLOWED_ACE_TYPE}}
}

func inspectControllerResourceRoot(root string, cfg Config, req Request) (FileIdentity, error) {
	return inspectWindowsResourceRoot(root, cfg, req, false)
}
func inspectWorkerResourceRoot(root string, cfg Config, req Request) (FileIdentity, error) {
	return inspectWindowsResourceRoot(root, cfg, req, true)
}

func inspectRootForRelease(root string, cfg Config, req Request) (FileIdentity, error) {
	file, err := inspectWorkerResourceRoot(root, cfg, req)
	if err != nil {
		return inspectControllerResourceRoot(root, cfg, req)
	}
	return file, nil
}

func inspectStagingParentIdentity(cfg Config) (FileIdentity, error) {
	if err := verifyStagingBoundary(cfg); err != nil {
		return FileIdentity{}, err
	}
	dir, err := openWindowsDirectory(cfg.StagingParent, cfg)
	if err != nil {
		return FileIdentity{}, err
	}
	defer dir.close()
	return dir.file, nil
}

func inspectReleaseRoot(root string, cfg Config, req Request) (FileIdentity, FileIdentity, error) {
	file, err := inspectRootForRelease(root, cfg, req)
	if err != nil {
		return FileIdentity{}, FileIdentity{}, err
	}
	parent, err := inspectStagingParentIdentity(cfg)
	return file, parent, err
}

func requireRootAbsent(root string, cfg Config) error {
	parent, err := inspectStagingParentIdentity(cfg)
	if err != nil {
		return err
	}
	return requireReleasedRootAbsent(root, cfg, parent)
}

func requireReleasedRootAbsent(root string, cfg Config, parent FileIdentity) error {
	if !nativeWorkerPath(root) || filepath.Dir(root) != cfg.StagingParent || parent.Created == 0 {
		return ErrUnsafePath
	}
	dir, err := openWindowsDirectory(cfg.StagingParent, cfg)
	if err != nil {
		return err
	}
	defer dir.close()
	if dir.file != parent || verifyStagingBoundary(cfg) != nil {
		return ErrLease
	}
	h, err := openWindowsChild(dir.handle(), filepath.Base(root), workerMetadataRights, windows.FILE_OPEN, windows.FILE_DIRECTORY_FILE, nil)
	if err == nil {
		windows.CloseHandle(h)
		return ErrUnsafePath
	}
	if errors.Is(err, windows.STATUS_OBJECT_NAME_NOT_FOUND) {
		return nil
	}
	return ErrUnsafePath
}
