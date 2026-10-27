//go:build windows

package worker

import (
	"errors"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsWorkerRejectsPrivilegeEscalation(t *testing.T) {
	allowed := windows.LUID{LowPart: 11}
	privileged := windows.LUID{LowPart: 12}
	for _, tc := range []struct {
		name       string
		privileges []windows.LUIDAndAttributes
		unsafe     bool
	}{
		{name: "no privileges"},
		{name: "disabled dangerous privilege", privileges: []windows.LUIDAndAttributes{{Luid: privileged}}, unsafe: true},
		{name: "disabled change-notify", privileges: []windows.LUIDAndAttributes{{Luid: allowed}}},
		{name: "enabled change-notify", privileges: []windows.LUIDAndAttributes{{Luid: allowed, Attributes: windows.SE_PRIVILEGE_ENABLED}}},
		{name: "enabled other privilege", privileges: []windows.LUIDAndAttributes{{Luid: privileged, Attributes: windows.SE_PRIVILEGE_ENABLED}}, unsafe: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := validateWindowsWorkerPrivilegeAllowlist(tc.privileges, allowed)
			if (err != nil) != tc.unsafe {
				t.Fatalf("privilege admission: got %v, unsafe=%v", err, tc.unsafe)
			}
		})
	}
}

func TestWindowsWorkerRejectsPrivilegedAndForbiddenGroups(t *testing.T) {
	for _, tc := range []struct {
		sid        string
		attributes uint32
		forbidden  []string
		unsafe     bool
	}{
		{"S-1-5-32-545", windows.SE_GROUP_ENABLED, nil, false},
		{"S-1-5-32-544", windows.SE_GROUP_ENABLED, nil, true},
		{"S-1-5-32-544", 0, nil, true},
		{"S-1-5-32-544", windows.SE_GROUP_USE_FOR_DENY_ONLY, nil, false},
		{"S-1-5-32-551", windows.SE_GROUP_ENABLED, nil, true},
		{"S-1-5-21-1-2-3-512", windows.SE_GROUP_ENABLED, nil, true},
		{"S-1-5-21-1-2-3-1001", windows.SE_GROUP_ENABLED, []string{"S-1-5-21-1-2-3-1001"}, true},
		{"S-1-5-21-1-2-3-1001", windows.SE_GROUP_USE_FOR_DENY_ONLY, []string{"S-1-5-21-1-2-3-1001"}, true},
	} {
		t.Run(tc.sid, func(t *testing.T) {
			sid, err := windows.StringToSid(tc.sid)
			if err != nil {
				t.Fatal(err)
			}
			err = validateWindowsWorkerGroups([]windows.SIDAndAttributes{{Sid: sid, Attributes: tc.attributes}}, tc.forbidden)
			if (err != nil) != tc.unsafe {
				t.Fatalf("group admission: got %v, unsafe=%v", err, tc.unsafe)
			}
		})
	}
}

func TestWindowsWorkerIntegrityCannotExceedMedium(t *testing.T) {
	for _, tc := range []struct {
		sid  string
		safe bool
	}{
		{"S-1-16-0", true}, {"S-1-16-4096", true}, {"S-1-16-8192", true},
		{"S-1-16-8448", false}, {"S-1-16-12288", false}, {"S-1-16-16384", false}, {"S-1-5-8192", false},
	} {
		sid, err := windows.StringToSid(tc.sid)
		if err != nil {
			t.Fatal(err)
		}
		if safeWindowsWorkerIntegrity(sid, windows.SE_GROUP_INTEGRITY) != tc.safe || safeWindowsWorkerIntegrity(sid, 0) {
			t.Fatalf("integrity admission: %s", tc.sid)
		}
	}
}

func TestWindowsWorkerTokenRequiresKernelIdentity(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	const workerSID = "S-1-5-21-1-2-3-1001"
	if err := ValidateWindowsWorkerToken(0, workerSID); !errors.Is(err, ErrIdentity) {
		t.Fatalf("missing token: %v", err)
	}
	token := windows.GetCurrentProcessToken()
	user, err := token.GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	sid := user.User.Sid.String()
	if err := ValidateWindowsWorkerToken(token, sid, sid); !errors.Is(err, ErrIdentity) {
		t.Fatalf("operator token: %v", err)
	}
	if sid != workerSID {
		if err := ValidateWindowsWorkerToken(token, workerSID); !errors.Is(err, ErrIdentity) {
			t.Fatalf("asserted worker SID: %v", err)
		}
	}
	var impersonation windows.Token
	if err := windows.DuplicateTokenEx(token, windows.TOKEN_QUERY, nil, windows.SecurityIdentification, windows.TokenImpersonation, &impersonation); err != nil {
		t.Fatal(err)
	}
	defer impersonation.Close()
	if err := ValidateWindowsWorkerToken(impersonation, sid); !errors.Is(err, ErrIdentity) {
		t.Fatalf("impersonation token: %v", err)
	}
}
