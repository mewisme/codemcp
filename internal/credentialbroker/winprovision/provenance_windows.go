//go:build windows

package winprovision

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"

	"go.mewis.me/codemcp/internal/credentialbroker/windowsipc"
)

const installerRoot = `C:\ProgramData\CodeMCP\installer`

type NativeProvenance struct{}

func OpenNativeProvenance() (*NativeProvenance, error) {
	if err := verifyNativeController(); err != nil {
		return nil, err
	}
	if err := verifyInstallerDirectory("approvals"); err != nil {
		return nil, err
	}
	if err := verifyInstallerDirectory("events"); err != nil {
		return nil, err
	}
	return &NativeProvenance{}, nil
}

func verifyInstallerDirectory(child string) error {
	if child != "approvals" && child != "events" {
		return ErrUnsafe
	}
	system, _ := windows.StringToSid("S-1-5-18")
	admin, _ := windows.StringToSid("S-1-5-32-544")
	for _, name := range []string{`C:\ProgramData\CodeMCP`, installerRoot, filepath.Join(installerRoot, child)} {
		attrs, err := windows.GetFileAttributes(windows.StringToUTF16Ptr(name))
		if err != nil || attrs&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return ErrUnsafe
		}
		sd, err := windows.GetNamedSecurityInfo(name, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
		if err != nil || sd == nil {
			return ErrUnsafe
		}
		owner, _, err := sd.Owner()
		publicRoot := name == `C:\ProgramData\CodeMCP` && windowsipc.VerifyPublicPolicyDescriptor(sd) == nil
		if err != nil || owner == nil || !owner.Equals(system) && !owner.Equals(admin) ||
			!aclStrictFile(sd, []*windows.SID{system, admin}, nil) && !publicRoot {
			return ErrUnsafe
		}
	}
	return nil
}

func protectedFileDescriptor() (*windows.SECURITY_DESCRIPTOR, error) {
	sd, err := windows.SecurityDescriptorFromString("O:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)")
	if err != nil {
		return nil, ErrUnsafe
	}
	system, _ := windows.StringToSid("S-1-5-18")
	admin, _ := windows.StringToSid("S-1-5-32-544")
	if !aclStrictFile(sd, []*windows.SID{system, admin}, nil) {
		return nil, ErrUnsafe
	}
	return sd, nil
}

func readApproved(path string) ([]byte, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, errors.Join(ErrDenied, err)
	}
	h, err := windows.CreateFile(name, windows.GENERIC_READ|windows.READ_CONTROL, windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, errors.Join(ErrDenied, err)
	}
	defer windows.CloseHandle(h)
	var info windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(h, &info) != nil || info.FileAttributes&(windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0 || info.NumberOfLinks != 1 || info.FileSizeHigh != 0 || info.FileSizeLow > 2048 {
		return nil, ErrDenied
	}
	sd, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil || sd == nil {
		return nil, ErrDenied
	}
	system, _ := windows.StringToSid("S-1-5-18")
	admin, _ := windows.StringToSid("S-1-5-32-544")
	owner, _, err := sd.Owner()
	if err != nil || owner == nil || !owner.Equals(system) && !owner.Equals(admin) || !aclStrictFile(sd, []*windows.SID{system, admin}, nil) {
		return nil, ErrDenied
	}
	data := make([]byte, info.FileSizeLow)
	var n uint32
	if err := windows.ReadFile(h, data, &n, nil); err != nil || n != uint32(len(data)) {
		return nil, ErrDenied
	}
	var after windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(h, &after) != nil ||
		info.FileAttributes != after.FileAttributes || info.VolumeSerialNumber != after.VolumeSerialNumber ||
		info.FileIndexHigh != after.FileIndexHigh || info.FileIndexLow != after.FileIndexLow ||
		info.NumberOfLinks != after.NumberOfLinks || info.FileSizeHigh != after.FileSizeHigh ||
		info.FileSizeLow != after.FileSizeLow || info.CreationTime != after.CreationTime || info.LastWriteTime != after.LastWriteTime {
		return nil, ErrDenied
	}
	return data, nil
}

func writeImmutable(path string, data []byte) error {
	sd, err := protectedFileDescriptor()
	if err != nil {
		return err
	}
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return ErrUnsafe
	}
	sa := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: sd}
	h, err := windows.CreateFile(name, windows.GENERIC_WRITE|windows.READ_CONTROL, 0, &sa, windows.CREATE_NEW, windows.FILE_ATTRIBUTE_NORMAL|windows.FILE_FLAG_WRITE_THROUGH|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)
	got, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil || got == nil {
		return ErrUnsafe
	}
	system, _ := windows.StringToSid("S-1-5-18")
	admin, _ := windows.StringToSid("S-1-5-32-544")
	owner, _, err := got.Owner()
	if err != nil || owner == nil || !owner.Equals(system) && !owner.Equals(admin) || !aclStrictFile(got, []*windows.SID{system, admin}, nil) {
		return ErrUnsafe
	}
	var n uint32
	if err := windows.WriteFile(h, data, &n, nil); err != nil || int(n) != len(data) {
		return ErrUnsafe
	}
	if windows.FlushFileBuffers(h) != nil {
		return ErrUnsafe
	}
	return nil
}

func (NativeProvenance) Consume(ctx context.Context, receipt Receipt) error {
	if ctx.Err() != nil || verifyInstallerDirectory("approvals") != nil || verifyNativeController() != nil || verifyReceiptSignature(receipt) != nil {
		return ErrDenied
	}
	if _, err := (NativeOperator{}).ElevatedOperator(ctx); err != nil {
		return ErrDenied
	}
	data, err := json.Marshal(receipt)
	if err != nil {
		return ErrDenied
	}
	sum := sha256.Sum256(data)
	id := hex.EncodeToString(sum[:])
	approved, err := readApproved(filepath.Join(installerRoot, "approvals", ".approved-"+id))
	if err != nil || !bytes.Equal(data, approved) {
		return ErrDenied
	}
	if verifyInstallerDirectory("approvals") != nil {
		return ErrDenied
	}
	if err := writeImmutable(filepath.Join(installerRoot, "approvals", ".spent-"+id), sum[:]); err != nil {
		return errors.Join(ErrDenied, err)
	}
	return nil
}

func (NativeProvenance) Append(ctx context.Context, record Record) error {
	if ctx.Err() != nil || verifyInstallerDirectory("events") != nil || verifyNativeController() != nil {
		return ErrUnsafe
	}
	if record.ProposalDigest == "" || record.Action == "" || record.Outcome == "" || record.Resource == "" {
		return ErrUnsafe
	}
	data, err := json.Marshal(record)
	if err != nil {
		return ErrUnsafe
	}
	var nonce [24]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return ErrUnsafe
	}
	name := "event-" + hex.EncodeToString(nonce[:]) + ".json"
	if err := writeImmutable(filepath.Join(installerRoot, "events", name), data); err != nil {
		return errors.Join(ErrUnsafe, err)
	}
	return nil
}
