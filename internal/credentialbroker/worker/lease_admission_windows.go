//go:build windows

package worker

import (
	"context"
	"errors"
	"runtime"

	"golang.org/x/sys/windows"
)

func verifyWindowsHelperIdentity(cfg Config) error {
	if !validSIDConfig(cfg) {
		return ErrIdentity
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil || user.User.Sid.String() != cfg.HelperSID {
		return ErrIdentity
	}
	var token windows.Token
	err = windows.OpenThreadToken(windows.CurrentThread(), windows.TOKEN_QUERY, true, &token)
	if err == nil {
		token.Close()
		return ErrIdentity
	}
	if !errors.Is(err, windows.ERROR_NO_TOKEN) {
		return ErrIdentity
	}
	return nil
}

func withWindowsOperationLease(ctx context.Context, cfg Config, lease RootLease, operation Operation, fn func(leaseRecord) error) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if ctx == nil || fn == nil {
		return ErrLease
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := verifyWindowsHelperIdentity(cfg); err != nil {
		return err
	}
	if _, err := ResourceGrantScope(cfg, lease, operation); err != nil {
		return err
	}
	return readWindowsOperationLease(ctx, cfg, lease, operation, fn)
}

func readWindowsOperationLease(ctx context.Context, cfg Config, lease RootLease, operation Operation, fn func(leaseRecord) error) error {
	if ctx == nil || fn == nil {
		return ErrLease
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	dir, err := openWindowsDirectoryPolicy(cfg.LeaseDir, cfg, true)
	if err != nil {
		return err
	}
	defer dir.close()
	if err := verifyWindowsLeaseDescriptor(dir.handle(), cfg); err != nil {
		return err
	}
	lock, err := openWindowsChild(dir.handle(), windowsLeaseLock, windows.FILE_GENERIC_READ|windows.READ_CONTROL,
		windows.FILE_OPEN, windows.FILE_NON_DIRECTORY_FILE, nil)
	if err != nil {
		return errors.Join(ErrLease, err)
	}
	defer windows.CloseHandle(lock)
	before, err := verifyWindowsLeaseFile(lock, cfg)
	if err != nil {
		return err
	}
	var overlap windows.Overlapped
	if err := windows.LockFileEx(lock, windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &overlap); err != nil {
		return errors.Join(ErrLease, err)
	}
	defer windows.UnlockFileEx(lock, 0, 1, 0, &overlap)
	after, err := verifyWindowsLeaseFile(lock, cfg)
	var info windows.ByHandleFileInformation
	var marker [1]byte
	var n uint32
	if err != nil || after != before || windows.GetFileInformationByHandle(lock, &info) != nil || info.FileSizeHigh != 0 || info.FileSizeLow != 1 ||
		windows.ReadFile(lock, marker[:], &n, nil) != nil || n != 1 || marker[0] != 1 {
		return ErrLease
	}
	journal, err := (&windowsLeaseStore{config: cfg}).read(dir.handle())
	if err != nil {
		return errors.Join(ErrLease, err)
	}
	record, err := operationLeaseRecord(journal, lease, operation)
	if err != nil {
		return err
	}
	if operation == OperationRelease {
		parent, err := inspectStagingParentIdentity(cfg)
		if err != nil || parent != record.ReleaseParent {
			return ErrLease
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return fn(record)
}
