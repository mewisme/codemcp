//go:build windows

package winprovision

import (
	"context"
	"errors"
	"path/filepath"
	"time"

	"golang.org/x/sys/windows"
)

func (NativeProvenance) LockMutation(ctx context.Context) (func() error, error) {
	if ctx == nil || ctx.Err() != nil || verifyNativeController() != nil || verifyInstallerDirectory("events") != nil {
		return nil, ErrDenied
	}
	wait, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	name, err := windows.UTF16PtrFromString(filepath.Join(installerRoot, "events", ".mutation.lock"))
	if err != nil {
		return nil, ErrUnsafe
	}
	timer := time.NewTicker(25 * time.Millisecond)
	defer timer.Stop()
	for {
		handle, err := windows.CreateFile(name, windows.GENERIC_READ|windows.READ_CONTROL, 0, nil,
			windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
		if err == nil {
			if !validMutationLock(handle) || verifyInstallerDirectory("events") != nil {
				windows.CloseHandle(handle)
				return nil, ErrUnsafe
			}
			return func() error { return windows.CloseHandle(handle) }, nil
		}
		if !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
			return nil, errors.Join(ErrDenied, err)
		}
		select {
		case <-wait.Done():
			return nil, wait.Err()
		case <-timer.C:
		}
	}
}

func validMutationLock(handle windows.Handle) bool {
	var info windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(handle, &info) != nil ||
		info.FileAttributes&(windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
		info.NumberOfLinks != 1 || info.FileSizeHigh != 0 || info.FileSizeLow != 0 {
		return false
	}
	sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil || sd == nil {
		return false
	}
	system, _ := windows.StringToSid("S-1-5-18")
	admin, _ := windows.StringToSid("S-1-5-32-544")
	owner, _, err := sd.Owner()
	return err == nil && owner != nil && (owner.Equals(system) || owner.Equals(admin)) &&
		aclStrictFile(sd, []*windows.SID{system, admin}, nil)
}
