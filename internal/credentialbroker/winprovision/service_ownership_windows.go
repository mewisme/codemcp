//go:build windows

package winprovision

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"path/filepath"

	"golang.org/x/sys/windows"
)

func readNativeServiceOwnership(r Resource, description string) (string, error) {
	if verifyInstallerDirectory("events") != nil {
		return "", ErrUnsafe
	}
	return readServiceOwnership(r, description, func(name string) ([]byte, error) {
		data, err := readApproved(filepath.Join(installerRoot, "events", name))
		if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
			return nil, fs.ErrNotExist
		}
		return data, err
	})
}

func prepareNativeServiceOwnership(ctx context.Context, r Resource, token string) error {
	permit, _ := ctx.Value(nativePermitKey{}).(*nativePermit)
	if ctx.Err() != nil || !permit.inFlight(r, "create", false) || verifyNativeController() != nil || verifyInstallerDirectory("events") != nil {
		return ErrDenied
	}
	name, err := serviceOwnershipName(r, token)
	if err != nil {
		return err
	}
	data, err := encodeServiceOwnership(r, token)
	if err != nil {
		return err
	}
	return writeImmutable(filepath.Join(installerRoot, "events", name), data)
}

func retireNativeServiceOwnership(ctx context.Context, r Resource, token string) error {
	permit, _ := ctx.Value(nativePermitKey{}).(*nativePermit)
	rollback := ctx.Value(nativeRollbackKey{}) != nil
	if ctx.Err() != nil || !permit.inFlight(r, "remove", rollback) ||
		permit.ownership(r, rollback) != token || verifyNativeController() != nil || verifyInstallerDirectory("events") != nil {
		return ErrDenied
	}
	name, err := serviceOwnershipName(r, token)
	if err != nil {
		return err
	}
	data, err := encodeServiceOwnership(r, token)
	if err != nil {
		return err
	}
	path := filepath.Join(installerRoot, "events", "retired-"+name)
	if err := writeImmutable(path, data); err != nil {
		if !errors.Is(err, windows.ERROR_FILE_EXISTS) && !errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
			return err
		}
		previous, err := readApproved(path)
		if err != nil || !bytes.Equal(previous, data) {
			return ErrUnsafe
		}
	}
	return nil
}
