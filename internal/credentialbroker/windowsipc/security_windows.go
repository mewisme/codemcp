//go:build windows

package windowsipc

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const clientRights = 0x00120083

// NTFS maps GENERIC_ALL ACE rights to this file-object mask on disk.
const fileAllAccessRights windows.ACCESS_MASK = 0x001F01FF

type principals struct {
	broker     *windows.SID
	controller *windows.SID
	worker     *windows.SID
}

func identities(cfg Config) (principals, error) {
	var p principals
	if len(cfg.Key) != 32 || !validToken(cfg.ServiceName, 96) || !validScope(cfg.Scope) || !strings.HasPrefix(cfg.PipeName, `\\.\pipe\`) {
		return p, ErrInvalid
	}
	name := strings.TrimPrefix(cfg.PipeName, `\\.\pipe\`)
	if len(name) == 0 || len(name) > 128 {
		return p, ErrInvalid
	}
	for _, c := range []byte(name) {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-') {
			return p, ErrInvalid
		}
	}
	var err error
	p.broker, err = windows.StringToSid(cfg.BrokerSID)
	if err != nil {
		return principals{}, ErrInvalid
	}
	p.controller, err = windows.StringToSid(cfg.ControllerSID)
	if err != nil {
		return principals{}, ErrInvalid
	}
	p.worker, err = windows.StringToSid(cfg.WorkerSID)
	if err != nil {
		return principals{}, ErrInvalid
	}
	if p.broker.Equals(p.controller) || p.broker.Equals(p.worker) || p.controller.Equals(p.worker) {
		return principals{}, ErrDenied
	}
	if p.broker.String() != cfg.BrokerSID || p.controller.String() != cfg.ControllerSID || p.worker.String() != cfg.WorkerSID {
		return principals{}, ErrInvalid
	}
	return p, nil
}

func ensureCurrentSID(want *windows.SID) error {
	if want == nil {
		return ErrDenied
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil || user == nil || user.User.Sid == nil || !user.User.Sid.Equals(want) {
		return ErrDenied
	}
	return nil
}

func makeDescriptor(p principals, journal bool) (*windows.SECURITY_DESCRIPTOR, error) {
	if p.broker == nil || p.controller == nil || p.worker == nil ||
		p.broker.Equals(p.controller) || p.broker.Equals(p.worker) || p.controller.Equals(p.worker) {
		return nil, ErrDenied
	}
	dacl := fmt.Sprintf("O:%sD:P(D;;GA;;;%s)(A;;GA;;;%s)", p.broker, p.worker, p.broker)
	if !journal {
		dacl += fmt.Sprintf("(A;;0x%08X;;;%s)", clientRights, p.controller)
	}
	sd, err := windows.SecurityDescriptorFromString(dacl)
	if err != nil || verifyDescriptor(sd, p, journal) != nil {
		return nil, ErrDenied
	}
	return sd, nil
}

func verifyDescriptor(sd *windows.SECURITY_DESCRIPTOR, p principals, journal bool) error {
	return verifyDescriptorRights(sd, p, journal, windows.GENERIC_ALL)
}

func verifyJournalFileDescriptor(sd *windows.SECURITY_DESCRIPTOR, p principals) error {
	return verifyDescriptorRights(sd, p, true, fileAllAccessRights)
}

func verifyDescriptorRights(sd *windows.SECURITY_DESCRIPTOR, p principals, journal bool, brokerRights windows.ACCESS_MASK) error {
	if sd == nil {
		return ErrDenied
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil || !owner.Equals(p.broker) {
		return ErrDenied
	}
	control, _, err := sd.Control()
	if err != nil || control&windows.SE_DACL_PROTECTED == 0 {
		return ErrDenied
	}
	acl, _, err := sd.DACL()
	if err != nil || acl == nil {
		return ErrDenied
	}
	count := uint16(3)
	if journal {
		count = 2
	}
	if acl.AceCount != count {
		return ErrDenied
	}
	type entry struct {
		sid  *windows.SID
		mask windows.ACCESS_MASK
		kind byte
	}
	entries := []entry{
		{p.worker, brokerRights, windows.ACCESS_DENIED_ACE_TYPE},
		{p.broker, brokerRights, windows.ACCESS_ALLOWED_ACE_TYPE},
	}
	if !journal {
		entries = append(entries, entry{p.controller, windows.ACCESS_MASK(clientRights), windows.ACCESS_ALLOWED_ACE_TYPE})
	}
	for i, expected := range entries {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(acl, uint32(i), &ace); err != nil || ace == nil || ace.Header.AceType != expected.kind ||
			ace.Mask != expected.mask || !(*windows.SID)(unsafe.Pointer(&ace.SidStart)).Equals(expected.sid) {
			return ErrDenied
		}
	}
	if clientRights&0x4 != 0 {
		return ErrDenied
	}
	return nil
}

func verifyPeerProcess(pipe windows.Handle, want *windows.SID, server bool) error {
	if want == nil {
		return ErrDenied
	}
	var pid uint32
	var err error
	if server {
		err = windows.GetNamedPipeServerProcessId(pipe, &pid)
	} else {
		err = windows.GetNamedPipeClientProcessId(pipe, &pid)
	}
	if err != nil || pid == 0 {
		return ErrDenied
	}
	proc, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return ErrDenied
	}
	defer windows.CloseHandle(proc)
	actual, err := windows.GetProcessId(proc)
	if err != nil || actual != pid {
		return ErrDenied
	}
	var token windows.Token
	if windows.OpenProcessToken(proc, windows.TOKEN_QUERY, &token) != nil {
		return ErrDenied
	}
	defer token.Close()
	user, err := token.GetTokenUser()
	if err != nil || user == nil || user.User.Sid == nil || !user.User.Sid.Equals(want) {
		return ErrDenied
	}
	var kind uint32
	var n uint32
	if err := windows.GetTokenInformation(token, windows.TokenType, (*byte)(unsafe.Pointer(&kind)), 4, &n); err != nil || n != 4 || kind != windows.TokenPrimary {
		return ErrDenied
	}
	state, err := windows.WaitForSingleObject(proc, 0)
	if err != nil || state != uint32(windows.WAIT_TIMEOUT) {
		return ErrDenied
	}
	var after uint32
	if server {
		err = windows.GetNamedPipeServerProcessId(pipe, &after)
	} else {
		err = windows.GetNamedPipeClientProcessId(pipe, &after)
	}
	if err != nil || after != pid {
		return ErrDenied
	}
	return nil
}

var impersonatePipe = windows.NewLazySystemDLL("advapi32.dll").NewProc("ImpersonateNamedPipeClient")

func verifyClientImpersonation(pipe windows.Handle, want *windows.SID) error {
	if want == nil {
		return ErrDenied
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	ok, _, _ := impersonatePipe.Call(uintptr(pipe))
	if ok == 0 {
		return ErrDenied
	}
	defer func() {
		if windows.RevertToSelf() != nil {
			windows.ExitProcess(1)
		}
	}()
	var token windows.Token
	if windows.OpenThreadToken(windows.CurrentThread(), windows.TOKEN_QUERY, true, &token) != nil {
		return ErrDenied
	}
	defer token.Close()
	var level uint32
	var n uint32
	if err := windows.GetTokenInformation(token, windows.TokenImpersonationLevel, (*byte)(unsafe.Pointer(&level)), 4, &n); err != nil || n != 4 || level != windows.SecurityImpersonation {
		return ErrDenied
	}
	user, err := token.GetTokenUser()
	if err != nil || user == nil || user.User.Sid == nil || !user.User.Sid.Equals(want) {
		return ErrDenied
	}
	return nil
}

type journal struct {
	dir string
	sd  *windows.SECURITY_DESCRIPTOR
	p   principals
}

func newJournal(cfg Config, p principals) (*journal, error) {
	dir, err := keyPath(cfg.JournalDir)
	if err != nil || verifyLocalParents(dir) != nil {
		return nil, ErrDenied
	}
	path, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return nil, ErrDenied
	}
	handle, err := windows.CreateFile(path, windows.READ_CONTROL|windows.FILE_READ_ATTRIBUTES, windows.FILE_SHARE_READ,
		nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, ErrDenied
	}
	defer windows.CloseHandle(handle)
	var info windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(handle, &info) != nil || info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return nil, ErrDenied
	}
	got, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil || verifyJournalFileDescriptor(got, p) != nil {
		return nil, ErrDenied
	}
	sd, err := makeDescriptor(p, true)
	if err != nil {
		return nil, err
	}
	return &journal{dir: dir, sd: sd, p: p}, nil
}

func (j *journal) consume(req Request) error {
	if j == nil || j.sd == nil {
		return ErrDenied
	}
	if err := ensureCurrentSID(j.p.broker); err != nil {
		return err
	}
	// Revalidate the pre-provisioned root before each marker creation.
	cfg := Config{JournalDir: j.dir}
	if _, err := newJournal(cfg, j.p); err != nil {
		return ErrDenied
	}
	input := []byte("codemcp/windowsipc/replay/v1\x00" + req.ControllerSID + "\x00" + req.BrokerSID + "\x00" + req.Nonce)
	digest := sha256.Sum256(input)
	path, err := windows.UTF16PtrFromString(filepath.Join(j.dir, hex.EncodeToString(digest[:])+".nonce"))
	if err != nil {
		return ErrDenied
	}
	sa := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: j.sd}
	fd, err := windows.CreateFile(path, windows.GENERIC_WRITE|windows.READ_CONTROL, 0, &sa, windows.CREATE_NEW,
		windows.FILE_ATTRIBUTE_NORMAL|windows.FILE_FLAG_WRITE_THROUGH|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		if errors.Is(err, windows.ERROR_FILE_EXISTS) || errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
			return ErrDenied
		}
		return ErrDenied
	}
	defer windows.CloseHandle(fd)
	got, err := windows.GetSecurityInfo(fd, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil || verifyJournalFileDescriptor(got, j.p) != nil {
		return ErrDenied
	}
	var n uint32
	if err := windows.WriteFile(fd, digest[:], &n, nil); err != nil || int(n) != len(digest) {
		return ErrDenied
	}
	if windows.FlushFileBuffers(fd) != nil {
		return ErrDenied
	}
	return nil
}
