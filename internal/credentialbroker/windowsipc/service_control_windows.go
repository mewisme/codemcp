//go:build windows

package windowsipc

import (
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

const ServiceQueryRights windows.ACCESS_MASK = windows.SERVICE_QUERY_CONFIG | windows.SERVICE_QUERY_STATUS

func BrokerServiceDescriptor(brokerSID, controllerSID string) (*windows.SECURITY_DESCRIPTOR, error) {
	if !policySID(brokerSID, true) || !policySID(controllerSID, false) || brokerSID == controllerSID {
		return nil, ErrDenied
	}
	sd, err := windows.SecurityDescriptorFromString(fmt.Sprintf("O:SYD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x%08X;;;%s)(A;;0x%08X;;;%s)",
		ServiceQueryRights, brokerSID, ServiceQueryRights, controllerSID))
	if err != nil || VerifyBrokerServiceDescriptor(sd, brokerSID, controllerSID) != nil {
		return nil, ErrDenied
	}
	return sd, nil
}

func VerifyBrokerServiceDescriptor(sd *windows.SECURITY_DESCRIPTOR, brokerSID, controllerSID string) error {
	if sd == nil || !policySID(brokerSID, true) || !policySID(controllerSID, false) || brokerSID == controllerSID {
		return ErrDenied
	}
	system, _ := windows.StringToSid("S-1-5-18")
	admin, _ := windows.StringToSid("S-1-5-32-544")
	owner, _, err := sd.Owner()
	if err != nil || owner == nil || !owner.Equals(system) && !owner.Equals(admin) {
		return ErrDenied
	}
	control, _, err := sd.Control()
	if err != nil || control&windows.SE_DACL_PROTECTED == 0 {
		return ErrDenied
	}
	acl, _, err := sd.DACL()
	if err != nil || acl == nil || acl.AceCount != 4 {
		return ErrDenied
	}
	seen := map[string]bool{}
	for i := uint32(0); i < uint32(acl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(acl, i, &ace) != nil || ace == nil || ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE || ace.Header.AceFlags != 0 {
			return ErrDenied
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		value := sid.String()
		if seen[value] {
			return ErrDenied
		}
		seen[value] = true
		switch {
		case sid.Equals(system), sid.Equals(admin):
			if ace.Mask != windows.GENERIC_ALL && ace.Mask != windows.SERVICE_ALL_ACCESS {
				return ErrDenied
			}
		case value == brokerSID, value == controllerSID:
			if ace.Mask != ServiceQueryRights {
				return ErrDenied
			}
		default:
			return ErrDenied
		}
	}
	if !seen[system.String()] || !seen[admin.String()] || !seen[brokerSID] || !seen[controllerSID] {
		return ErrDenied
	}
	return nil
}
