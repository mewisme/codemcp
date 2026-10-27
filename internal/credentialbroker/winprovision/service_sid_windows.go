//go:build windows

package winprovision

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

var rtlCreateServiceSID = windows.NewLazySystemDLL("ntdll.dll").NewProc("RtlCreateServiceSid")

func nativeServiceSID(name string) (*windows.SID, error) {
	if name != "CodeMCPCredentialBroker" && name != "CodeMCPWorkerHelper" {
		return nil, ErrUnsafe
	}
	if rtlCreateServiceSID.Find() != nil {
		return nil, ErrUnsupported
	}
	service, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return nil, ErrUnsafe
	}
	var size uint32
	status, _, _ := rtlCreateServiceSID.Call(uintptr(unsafe.Pointer(service)), 0, uintptr(unsafe.Pointer(&size)))
	if windows.NTStatus(status) != windows.STATUS_BUFFER_TOO_SMALL || size == 0 || size > 68 {
		return nil, ErrUnsafe
	}
	buffer := make([]byte, size)
	status, _, _ = rtlCreateServiceSID.Call(uintptr(unsafe.Pointer(service)), uintptr(unsafe.Pointer(&buffer[0])), uintptr(unsafe.Pointer(&size)))
	sid := (*windows.SID)(unsafe.Pointer(&buffer[0]))
	if windows.NTStatus(status) != 0 || !sid.IsValid() {
		return nil, ErrUnsafe
	}
	return sid, nil
}
