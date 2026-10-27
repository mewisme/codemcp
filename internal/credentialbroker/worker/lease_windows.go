//go:build windows

package worker

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"
)

const windowsLeaseJournal = "leases.json"
const windowsLeaseLock = "leases.lock"
const windowsMaxLeaseBytes = 16 << 20

type windowsLeaseStore struct{ config Config }

func newLeaseStore(cfg Config) (leaseStore, error) {
	if cfg.LeaseDir == "" {
		return nil, ErrUnprovisioned
	}
	if err := verifyServiceIdentity(cfg); err != nil {
		return nil, err
	}
	s := &windowsLeaseStore{config: cfg}
	if err := s.withLocked(func(*leaseJournal, func() error) error { return nil }); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *windowsLeaseStore) withLocked(fn func(*leaseJournal, func() error) error) error {
	if s == nil || fn == nil || verifyServiceIdentity(s.config) != nil {
		return ErrIdentity
	}
	dir, err := openWindowsDirectoryPolicy(s.config.LeaseDir, s.config, true)
	if err != nil {
		return err
	}
	defer dir.close()
	if err := verifyWindowsLeaseDescriptor(dir.handle(), s.config); err != nil {
		return err
	}
	sd, err := windowsLeaseDescriptor(s.config)
	if err != nil {
		return err
	}
	lock, err := openWindowsChild(dir.handle(), windowsLeaseLock, windows.FILE_GENERIC_READ|windows.FILE_GENERIC_WRITE|windows.READ_CONTROL, windows.FILE_CREATE, windows.FILE_NON_DIRECTORY_FILE, sd)
	if errors.Is(err, windows.STATUS_OBJECT_NAME_COLLISION) {
		lock, err = openWindowsChild(dir.handle(), windowsLeaseLock, windows.FILE_GENERIC_READ|windows.FILE_GENERIC_WRITE|windows.READ_CONTROL, windows.FILE_OPEN, windows.FILE_NON_DIRECTORY_FILE, nil)
	}
	if err != nil {
		return err
	}
	defer windows.CloseHandle(lock)
	before, err := verifyWindowsLeaseFile(lock, s.config)
	if err != nil {
		return err
	}
	var overlap windows.Overlapped
	if windows.LockFileEx(lock, windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &overlap) != nil {
		return ErrLease
	}
	defer windows.UnlockFileEx(lock, 0, 1, 0, &overlap)
	after, err := verifyWindowsLeaseFile(lock, s.config)
	if err != nil || after != before {
		return ErrLease
	}
	var info windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(lock, &info) != nil || info.FileSizeHigh != 0 || info.FileSizeLow > 1 {
		return ErrLease
	}
	ready := info.FileSizeLow == 1
	if ready {
		var state [1]byte
		var n uint32
		if windows.ReadFile(lock, state[:], &n, nil) != nil || n != 1 || state[0] != 1 {
			return ErrLease
		}
	}
	j, err := s.read(dir.handle())
	if errors.Is(err, windows.STATUS_OBJECT_NAME_NOT_FOUND) && !ready {
		j = &leaseJournal{Version: 1, ConfigID: leaseConfigID(s.config), Records: map[string]leaseRecord{}}
		err = s.write(dir, j)
	}
	if err != nil {
		return errors.Join(ErrLease, err)
	}
	if !ready {
		if len(j.Records) != 0 {
			return ErrLease
		}
		var n uint32
		if windows.WriteFile(lock, []byte{1}, &n, nil) != nil || n != 1 || windows.FlushFileBuffers(lock) != nil {
			return ErrLease
		}
	}
	return fn(j, func() error { return s.write(dir, j) })
}

func verifyWindowsLeaseFile(handle windows.Handle, cfg Config) (FileIdentity, error) {
	id, err := windowsFileIdentity(handle, false)
	if err != nil {
		return FileIdentity{}, err
	}
	if err := verifyWindowsLeaseDescriptor(handle, cfg); err != nil {
		return FileIdentity{}, err
	}
	return id, nil
}

func (s *windowsLeaseStore) read(dir windows.Handle) (*leaseJournal, error) {
	h, err := openWindowsChild(dir, windowsLeaseJournal, windows.FILE_GENERIC_READ|windows.READ_CONTROL, windows.FILE_OPEN, windows.FILE_NON_DIRECTORY_FILE, nil)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(h), windowsLeaseJournal)
	defer file.Close()
	id, err := verifyWindowsLeaseFile(h, s.config)
	if err != nil {
		return nil, err
	}
	var before, after windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(h, &before) != nil || before.FileSizeHigh != 0 || before.FileSizeLow > windowsMaxLeaseBytes {
		return nil, ErrLease
	}
	data, err := io.ReadAll(io.LimitReader(file, windowsMaxLeaseBytes+1))
	if err != nil || len(data) != int(before.FileSizeLow) {
		return nil, ErrLease
	}
	current, err := verifyWindowsLeaseFile(h, s.config)
	if err != nil || current != id || windows.GetFileInformationByHandle(h, &after) != nil || before.LastWriteTime != after.LastWriteTime || before.FileSizeLow != after.FileSizeLow {
		return nil, ErrLease
	}
	return decodeLeaseJournal(data, s.config)
}

func (s *windowsLeaseStore) write(dir *windowsDirectory, j *leaseJournal) (err error) {
	data, err := json.Marshal(j)
	if err != nil || len(data) > windowsMaxLeaseBytes {
		return ErrLease
	}
	var nonce [16]byte
	if _, err = rand.Read(nonce[:]); err != nil {
		return err
	}
	name := ".leases-" + hex.EncodeToString(nonce[:])
	sd, err := windowsLeaseDescriptor(s.config)
	if err != nil {
		return err
	}
	h, err := openWindowsChild(dir.handle(), name, windows.FILE_GENERIC_WRITE|windows.FILE_GENERIC_READ|windows.READ_CONTROL|windows.DELETE, windows.FILE_CREATE, windows.FILE_NON_DIRECTORY_FILE, sd)
	if err != nil {
		return err
	}
	file := os.NewFile(uintptr(h), name)
	closed := false
	defer func() {
		if !closed {
			err = errors.Join(err, file.Close())
		}
	}()
	id, err := verifyWindowsLeaseFile(h, s.config)
	if err != nil {
		return err
	}
	for len(data) > 0 {
		n, e := file.Write(data)
		if e != nil {
			return e
		}
		if n <= 0 {
			return io.ErrShortWrite
		}
		data = data[n:]
	}
	if err = windows.FlushFileBuffers(h); err != nil {
		return err
	}
	if err = file.Close(); err != nil {
		return err
	}
	closed = true
	from, _ := windows.UTF16PtrFromString(filepath.Join(s.config.LeaseDir, name))
	to, _ := windows.UTF16PtrFromString(filepath.Join(s.config.LeaseDir, windowsLeaseJournal))
	if err = windows.MoveFileEx(from, to, windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH); err != nil {
		return err
	}
	check, err := openWindowsChild(dir.handle(), windowsLeaseJournal, windows.FILE_GENERIC_READ|windows.READ_CONTROL, windows.FILE_OPEN, windows.FILE_NON_DIRECTORY_FILE, nil)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(check)
	current, err := verifyWindowsLeaseFile(check, s.config)
	// NTFS replacement can retain the destination's older creation timestamp.
	if err != nil || current.Device != id.Device || current.Inode != id.Inode {
		return ErrLease
	}
	return nil
}
