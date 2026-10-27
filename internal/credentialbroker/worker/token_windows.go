//go:build windows

package worker

import (
	"errors"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// ValidateWindowsWorkerToken checks a provisioned primary token; it never acquires
// a token from an asserted SID or substitutes the calling process identity.
func ValidateWindowsWorkerToken(token windows.Token, expectedSID string, forbiddenSIDs ...string) error {
	if token == 0 || !canonicalResourceSID(expectedSID, true) {
		return ErrIdentity
	}
	user, err := token.GetTokenUser()
	if err != nil || user.User.Sid == nil || user.User.Sid.String() != expectedSID {
		return ErrIdentity
	}
	for _, forbidden := range forbiddenSIDs {
		if forbidden == expectedSID {
			return ErrIdentity
		}
	}
	for _, check := range []struct{ class, want uint32 }{
		{windows.TokenType, windows.TokenPrimary}, {windows.TokenElevation, 0}, {windows.TokenUIAccess, 0},
	} {
		value, err := windowsTokenUint32(token, check.class)
		if err != nil || value != check.want {
			return ErrIdentity
		}
	}
	if _, err := windowsWorkerIntegrity(token); err != nil {
		return ErrIdentity
	}
	groups, err := token.GetTokenGroups()
	if err != nil || groups == nil {
		return ErrIdentity
	}
	if err := validateWindowsWorkerGroups(groups.AllGroups(), forbiddenSIDs); err != nil {
		return err
	}
	_, err = windowsWorkerPrivileges(token)
	return err
}

func windowsTokenUint32(token windows.Token, class uint32) (uint32, error) {
	var value, got uint32
	err := windows.GetTokenInformation(token, class, (*byte)(unsafe.Pointer(&value)), uint32(unsafe.Sizeof(value)), &got)
	if err != nil || got != uint32(unsafe.Sizeof(value)) {
		return 0, ErrIdentity
	}
	return value, nil
}

func windowsTokenInformation(token windows.Token, class uint32) ([]byte, error) {
	var needed uint32
	err := windows.GetTokenInformation(token, class, nil, 0, &needed)
	if !errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER) || needed == 0 || needed > 64*1024 {
		return nil, ErrIdentity
	}
	buf := make([]byte, needed)
	var got uint32
	if windows.GetTokenInformation(token, class, &buf[0], needed, &got) != nil || got == 0 || got > needed {
		return nil, ErrIdentity
	}
	return buf[:got], nil
}

func safeWindowsWorkerIntegrity(sid *windows.SID, attributes uint32) bool {
	if sid == nil || !sid.IsValid() || attributes&windows.SE_GROUP_INTEGRITY == 0 {
		return false
	}
	switch sid.String() {
	case "S-1-16-0", "S-1-16-4096", "S-1-16-8192":
		return true
	}
	return false
}

func windowsWorkerIntegrity(token windows.Token) (uint32, error) {
	buf, err := windowsTokenInformation(token, windows.TokenIntegrityLevel)
	if err != nil || len(buf) < int(unsafe.Sizeof(windows.Tokenmandatorylabel{})) {
		return 0, ErrIdentity
	}
	label := (*windows.Tokenmandatorylabel)(unsafe.Pointer(&buf[0]))
	if !safeWindowsWorkerIntegrity(label.Label.Sid, label.Label.Attributes) {
		return 0, ErrIdentity
	}
	return label.Label.Sid.SubAuthority(0), nil
}

func validateWindowsWorkerGroups(groups []windows.SIDAndAttributes, forbidden []string) error {
	for _, group := range groups {
		if group.Sid == nil || !group.Sid.IsValid() || group.Attributes & ^uint32(windows.SE_GROUP_VALID_ATTRIBUTES) != 0 {
			return ErrIdentity
		}
		sid := group.Sid.String()
		for _, excluded := range forbidden {
			if sid == excluded {
				return ErrIdentity
			}
		}
		// Disabled groups can be re-enabled; deny-only groups cannot grant rights.
		if group.Attributes&windows.SE_GROUP_USE_FOR_DENY_ONLY == 0 && privilegedWindowsWorkerGroup(sid) {
			return ErrIdentity
		}
	}
	return nil
}

func privilegedWindowsWorkerGroup(sid string) bool {
	if strings.HasPrefix(sid, "S-1-5-32-") {
		return sid != "S-1-5-32-545" && sid != "S-1-5-32-546"
	}
	if sid == "S-1-5-18" || sid == "S-1-5-19" || sid == "S-1-5-20" {
		return true
	}
	if strings.HasPrefix(sid, "S-1-5-21-") {
		rid := sid[strings.LastIndex(sid, "-")+1:]
		switch rid {
		case "512", "516", "518", "519", "520", "521", "526", "527":
			return true
		}
	}
	return false
}

func windowsWorkerPrivileges(token windows.Token) ([]windows.LUIDAndAttributes, error) {
	name, err := windows.UTF16PtrFromString("SeChangeNotifyPrivilege")
	if err != nil {
		return nil, err
	}
	var allowed windows.LUID
	if err := windows.LookupPrivilegeValue(nil, name, &allowed); err != nil {
		return nil, err
	}
	buf, err := windowsTokenInformation(token, windows.TokenPrivileges)
	header := unsafe.Offsetof(windows.Tokenprivileges{}.Privileges)
	if err != nil || uintptr(len(buf)) < header {
		return nil, ErrIdentity
	}
	info := (*windows.Tokenprivileges)(unsafe.Pointer(&buf[0]))
	if uintptr(info.PrivilegeCount) > (uintptr(len(buf))-header)/unsafe.Sizeof(windows.LUIDAndAttributes{}) {
		return nil, ErrIdentity
	}
	if info.PrivilegeCount == 0 {
		return nil, nil
	}
	privileges := append([]windows.LUIDAndAttributes(nil), info.AllPrivileges()...)
	if err := validateWindowsWorkerPrivilegeAllowlist(privileges, allowed); err != nil {
		return nil, err
	}
	return privileges, nil
}

func validateWindowsWorkerPrivilegeAllowlist(privileges []windows.LUIDAndAttributes, allowed windows.LUID) error {
	for _, privilege := range privileges {
		if privilege.Luid != allowed {
			return ErrIdentity
		}
	}
	return nil
}
