//go:build windows

package winprovision

import (
	"context"
	"errors"
	"runtime"

	"golang.org/x/sys/windows"
)

func withInstallerFilePrivileges(ctx context.Context, operation func() error) error {
	if ctx == nil || ctx.Err() != nil || operation == nil {
		return ErrDenied
	}
	if _, err := (NativeOperator{}).ElevatedOperator(ctx); err != nil {
		return ErrDenied
	}
	done := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		reusable := false
		// Exiting while locked discards a thread whose token could not be restored.
		defer func() {
			if reusable {
				runtime.UnlockOSThread()
			}
		}()
		restore, clean, err := enterInstallerFilePrivileges()
		reusable = clean
		if err != nil {
			done <- err
			return
		}
		reusable, result := finishFilePrivilegeScope(ctx, restore, operation)
		done <- result
	}()
	return <-done
}

func noThreadToken() bool {
	var token windows.Token
	err := windows.OpenThreadToken(windows.CurrentThread(), windows.TOKEN_QUERY, true, &token)
	if err == nil {
		token.Close()
	}
	return errors.Is(err, windows.ERROR_NO_TOKEN)
}

func enterInstallerFilePrivileges() (func() error, bool, error) {
	if !noThreadToken() {
		return nil, false, ErrDenied
	}
	var process, token windows.Token
	if windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_DUPLICATE|windows.TOKEN_QUERY, &process) != nil {
		return nil, true, ErrDenied
	}
	defer process.Close()
	if windows.DuplicateTokenEx(process, windows.TOKEN_QUERY|windows.TOKEN_ADJUST_PRIVILEGES|windows.TOKEN_IMPERSONATE,
		nil, windows.SecurityImpersonation, windows.TokenImpersonation, &token) != nil {
		return nil, true, ErrDenied
	}
	fail := func() (func() error, bool, error) {
		token.Close()
		return nil, true, ErrDenied
	}
	for _, name := range []string{"SeBackupPrivilege", "SeRestorePrivilege"} {
		value, err := windows.UTF16PtrFromString(name)
		if err != nil {
			return fail()
		}
		var luid windows.LUID
		if windows.LookupPrivilegeValue(nil, value, &luid) != nil {
			return fail()
		}
		privileges := windows.Tokenprivileges{PrivilegeCount: 1,
			Privileges: [1]windows.LUIDAndAttributes{{Luid: luid, Attributes: windows.SE_PRIVILEGE_ENABLED}}}
		if windows.AdjustTokenPrivileges(token, false, &privileges, 0, nil, nil) != nil {
			return fail()
		}
	}
	if windows.SetThreadToken(nil, token) != nil {
		token.Close()
		return nil, noThreadToken(), ErrDenied
	}
	return func() error {
		defer token.Close()
		if windows.SetThreadToken(nil, 0) != nil || !noThreadToken() {
			return ErrUnsafe
		}
		return nil
	}, false, nil
}
