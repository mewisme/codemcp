//go:build windows

package winprovision

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

type Native struct{}

func (Native) Create(ctx context.Context, r Resource) error { return createNativeService(ctx, r) }
func (Native) Repair(ctx context.Context, r Resource, before Observation) error {
	return repairNativeService(ctx, r, before)
}
func (Native) Restore(ctx context.Context, r Resource, before Observation) error {
	return restoreNativeService(ctx, r, before)
}
func (Native) Remove(ctx context.Context, r Resource) error { return removeNativeService(ctx, r) }

type NativeOperator struct{}

func (NativeOperator) ElevatedOperator(ctx context.Context) (string, error) {
	if ctx.Err() != nil {
		return "", ErrDenied
	}
	if verifyNativeController() != nil {
		return "", ErrDenied
	}
	token := windows.GetCurrentProcessToken()
	admins, err := windows.StringToSid("S-1-5-32-544")
	if err != nil || !token.IsElevated() {
		return "", ErrDenied
	}
	member, err := token.IsMember(admins)
	if err != nil || !member {
		return "", ErrDenied
	}
	user, err := token.GetTokenUser()
	if err != nil || user == nil || user.User.Sid == nil {
		return "", ErrDenied
	}
	id := user.User.Sid.String()
	if !strings.HasPrefix(id, "S-1-5-21-") {
		return "", ErrDenied
	}
	return id, nil
}

func (Native) Inspect(ctx context.Context, r Resource) (Observation, error) {
	if ctx.Err() != nil {
		return Observation{}, ctx.Err()
	}
	allowed := false
	resources, _ := (Proposal{Operation: Install}).resources()
	for _, known := range resources {
		if r == known {
			allowed = true
		}
	}
	if !allowed {
		return Observation{}, ErrUnsafe
	}
	if r.Kind == Service {
		return inspectService(r)
	}
	return inspectDirectory(r)
}

func inspectService(r Resource) (Observation, error) {
	o := Observation{SafeAncestors: safeWindowsParents(r.Image)}
	if !o.SafeAncestors {
		return o, ErrUnsafe
	}
	if err := verifyServiceImage(r); err != nil {
		return o, err
	}
	o.ImageVerified = true
	m, err := mgr.Connect()
	if err != nil {
		return o, err
	}
	defer m.Disconnect()
	s, err := m.OpenService(r.Name)
	if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
		return o, nil
	}
	if err != nil {
		return o, err
	}
	defer s.Close()
	o.Exists = true
	cfg, err := s.Config()
	if err != nil {
		return o, err
	}
	status, err := s.Query()
	if err != nil {
		return o, err
	}
	o.Stopped = status.State == svc.Stopped
	o.OriginalStartType = cfg.StartType
	o.OriginalSIDType = cfg.SidType
	o.IdentityVerified = cfg.ServiceType == windows.SERVICE_WIN32_OWN_PROCESS && strings.EqualFold(cfg.ServiceStartName, r.Account)
	if _, _, err := protectedServiceSIDs(); err != nil {
		o.IdentityVerified = false
	}
	o.IdentityVerified = o.IdentityVerified && strings.EqualFold(cfg.BinaryPathName, `"`+r.Image+`"`)
	sd, err := windows.GetNamedSecurityInfo(r.Name, windows.SE_SERVICE, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return o, err
	}
	o.OwnerVerified, o.DescriptorVerified = serviceSecurity(sd)
	if token, err := readNativeServiceOwnership(r, cfg.Description); err == nil {
		o.Managed = true
		o.Ownership = token
	}
	o.PolicyMatched = o.IdentityVerified && o.ImageVerified && o.DescriptorVerified && cfg.StartType == mgr.StartDisabled && cfg.SidType == windows.SERVICE_SID_TYPE_UNRESTRICTED
	return o, nil
}

func inspectDirectory(r Resource) (Observation, error) {
	o := Observation{SafeAncestors: safeWindowsParents(r.Name)}
	if !o.SafeAncestors {
		return o, ErrUnsafe
	}
	attrs, err := windows.GetFileAttributes(windows.StringToUTF16Ptr(r.Name))
	if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
		return o, nil
	}
	if err != nil {
		return o, err
	}
	o.Exists = true
	if attrs&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return o, ErrUnsafe
	}
	broker, worker, err := protectedServiceSIDs()
	if err != nil {
		return o, err
	}
	sd, err := windows.GetNamedSecurityInfo(r.Name, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return o, err
	}
	o.OwnerVerified, o.DescriptorVerified = secretSecurity(sd, broker, worker)
	if !o.DescriptorVerified {
		return o, ErrUnsafe
	}
	entries, err := os.ReadDir(r.Name)
	if err != nil {
		return o, err
	}
	o.Empty = len(entries) == 0
	o.IdentityVerified = true
	o.PolicyMatched = o.OwnerVerified && o.DescriptorVerified
	o.Managed = false
	return o, nil
}

func safeWindowsParents(name string) bool {
	clean := filepath.Clean(name)
	if !filepath.IsAbs(clean) || strings.HasPrefix(clean, `\\`) || strings.Contains(clean[len(filepath.VolumeName(clean)):], ":") {
		return false
	}
	for at := clean; ; at = filepath.Dir(at) {
		info, err := os.Lstat(at)
		if os.IsNotExist(err) && at == clean {
			continue
		}
		if err != nil {
			return false
		}
		if info.Mode()&os.ModeSymlink != 0 || info.Mode()&os.ModeIrregular != 0 {
			return false
		}
		attrs, err := windows.GetFileAttributes(windows.StringToUTF16Ptr(at))
		if err != nil || attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return false
		}
		if parent := filepath.Dir(at); parent == at {
			return true
		}
	}
}

func protectedServiceSIDs() (*windows.SID, *windows.SID, error) {
	broker, _, _, brokerErr := windows.LookupSID("", `NT SERVICE\CodeMCPCredentialBroker`)
	worker, _, _, workerErr := windows.LookupSID("", `NT SERVICE\CodeMCPWorkerHelper`)
	if brokerErr != nil || workerErr != nil || !dedicatedServiceSIDs(broker, worker) {
		return nil, nil, ErrUnsafe
	}
	return broker, worker, nil
}

func dedicatedServiceSIDs(broker, worker *windows.SID) bool {
	return broker != nil && worker != nil && separateVirtualServiceSIDs(broker.String(), worker.String())
}

func serviceSecurity(sd *windows.SECURITY_DESCRIPTOR) (bool, bool) {
	if sd == nil {
		return false, false
	}
	owner, _, err := sd.Owner()
	if err != nil {
		return false, false
	}
	system, _ := windows.StringToSid("S-1-5-18")
	admin, _ := windows.StringToSid("S-1-5-32-544")
	validOwner := owner != nil && (owner.Equals(system) || owner.Equals(admin))
	return validOwner, validOwner && aclStrict(sd, []*windows.SID{system, admin}, nil)
}

func secretSecurity(sd *windows.SECURITY_DESCRIPTOR, broker, worker *windows.SID) (bool, bool) {
	if sd == nil || broker == nil || worker == nil || broker.Equals(worker) {
		return false, false
	}
	owner, _, err := sd.Owner()
	validOwner := err == nil && owner != nil && owner.Equals(broker)
	return validOwner, validOwner && aclStrictFile(sd, []*windows.SID{broker}, worker)
}

func aclStrict(sd *windows.SECURITY_DESCRIPTOR, permitted []*windows.SID, denied *windows.SID) bool {
	return aclStrictRights(sd, permitted, denied, false)
}

func aclStrictFile(sd *windows.SECURITY_DESCRIPTOR, permitted []*windows.SID, denied *windows.SID) bool {
	return aclStrictRights(sd, permitted, denied, true)
}

func aclStrictRights(sd *windows.SECURITY_DESCRIPTOR, permitted []*windows.SID, denied *windows.SID, file bool) bool {
	if sd == nil || len(permitted) == 0 {
		return false
	}
	control, _, err := sd.Control()
	if err != nil || control&windows.SE_DACL_PROTECTED == 0 {
		return false
	}
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil || dacl.AceCount == 0 {
		return false
	}
	seen := map[string]bool{}
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(dacl, i, &ace) != nil || ace == nil || ace.Header.AceFlags != 0 ||
			(ace.Mask != windows.GENERIC_ALL && (!file || ace.Mask != 0x001F01FF)) {
			return false
		}
		id := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		if denied != nil && id.Equals(denied) && i == 0 && ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			seen["deny"] = true
			continue
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			return false
		}
		found := false
		for _, allow := range permitted {
			if id.Equals(allow) && !seen[allow.String()] {
				found = true
				seen[allow.String()] = true
			}
		}
		if !found {
			return false
		}
	}
	if int(dacl.AceCount) != len(permitted)+map[bool]int{true: 1, false: 0}[denied != nil] {
		return false
	}
	if denied != nil && !seen["deny"] {
		return false
	}
	for _, allow := range permitted {
		if !seen[allow.String()] {
			return false
		}
	}
	return true
}
