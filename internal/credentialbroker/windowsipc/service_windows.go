//go:build windows

package windowsipc

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

func verifyBrokerService(name string, broker *windows.SID, pid uint32, expectedImage string) error {
	if !validToken(name, 96) || broker == nil || pid == 0 || !dedicatedBrokerSID(broker.String()) || !validHex(expectedImage, 32) {
		return ErrDenied
	}
	manager, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
	if err != nil {
		return ErrDenied
	}
	defer windows.CloseServiceHandle(manager)
	value, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return ErrDenied
	}
	handle, err := windows.OpenService(manager, value, uint32(ServiceQueryRights))
	if err != nil {
		return ErrDenied
	}
	service := &mgr.Service{Name: name, Handle: handle}
	defer service.Close()
	config, err := service.Config()
	if err != nil || config.ServiceType != windows.SERVICE_WIN32_OWN_PROCESS {
		return ErrDenied
	}
	account, _, _, err := windows.LookupSID("", config.ServiceStartName)
	if err != nil || account == nil || !account.Equals(broker) {
		return ErrDenied
	}
	executable, err := serviceExecutable(config.BinaryPathName)
	if err != nil || verifyRunningImage(pid, executable, expectedImage) != nil {
		return ErrDenied
	}
	status, err := service.Query()
	if err != nil || status.State != svc.Running || status.ProcessId != pid {
		return ErrDenied
	}
	return nil
}

func serviceExecutable(command string) (string, error) {
	if command == "" || command != strings.TrimSpace(command) {
		return "", ErrDenied
	}
	var name string
	var args string
	if command[0] == '"' {
		end := strings.IndexByte(command[1:], '"')
		if end < 0 || end+2 >= len(command) || command[end+2] != ' ' {
			return "", ErrDenied
		}
		name = command[1 : end+1]
		args = command[end+3:]
	} else {
		name, args, _ = strings.Cut(command, " ")
	}
	if args == "" || strings.Count(args, `"`)%2 != 0 || strings.ContainsAny(args, "\r\n") ||
		!strings.EqualFold(filepath.Ext(name), ".exe") || strings.ContainsAny(name, "\"\t\r\n") {
		return "", ErrDenied
	}
	path, err := keyPath(name)
	if err != nil || !strings.EqualFold(path, name) {
		return "", ErrDenied
	}
	return path, nil
}

func verifyRunningImage(pid uint32, executable, expectedHash string) error {
	proc, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return ErrDenied
	}
	defer windows.CloseHandle(proc)
	var image [32768]uint16
	size := uint32(len(image))
	if windows.QueryFullProcessImageName(proc, 0, &image[0], &size) != nil || size == 0 || size >= uint32(len(image)) ||
		!strings.EqualFold(windows.UTF16ToString(image[:size]), executable) {
		return ErrDenied
	}
	if state, err := windows.WaitForSingleObject(proc, 0); err != nil || state != uint32(windows.WAIT_TIMEOUT) {
		return ErrDenied
	}
	if verifyImageDigest(executable, expectedHash) != nil {
		return ErrDenied
	}
	return nil
}

func verifyImageDigest(path, expected string) error {
	if !validHex(expected, 32) || verifyLocalParents(path) != nil {
		return ErrDenied
	}
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return ErrDenied
	}
	h, err := windows.CreateFile(name, windows.FILE_READ_DATA|windows.FILE_READ_ATTRIBUTES, windows.FILE_SHARE_READ|windows.FILE_SHARE_DELETE,
		nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return ErrDenied
	}
	f := os.NewFile(uintptr(h), path)
	defer f.Close()
	var before, after windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(h, &before) != nil || before.FileAttributes&(windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0 || before.FileSizeHigh != 0 || before.FileSizeLow == 0 || before.FileSizeLow > 128<<20 {
		return ErrDenied
	}
	hash := sha256.New()
	n, err := io.Copy(hash, io.LimitReader(f, int64(before.FileSizeLow)+1))
	if err != nil || n != int64(before.FileSizeLow) || windows.GetFileInformationByHandle(h, &after) != nil ||
		before.VolumeSerialNumber != after.VolumeSerialNumber || before.FileIndexHigh != after.FileIndexHigh || before.FileIndexLow != after.FileIndexLow || before.FileSizeHigh != after.FileSizeHigh || before.FileSizeLow != after.FileSizeLow || before.LastWriteTime != after.LastWriteTime {
		return ErrDenied
	}
	want, _ := hex.DecodeString(expected)
	if !hmac.Equal(hash.Sum(nil), want) {
		return ErrDenied
	}
	return nil
}

func dedicatedBrokerSID(sid string) bool {
	if strings.HasPrefix(sid, "S-1-5-80-") {
		return true
	}
	if !strings.HasPrefix(sid, "S-1-5-21-") {
		return false
	}
	parts := strings.Split(sid, "-")
	if len(parts) != 8 {
		return false
	}
	rid, err := strconv.ParseUint(parts[7], 10, 32)
	return err == nil && rid >= 1000
}
