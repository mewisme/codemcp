//go:build windows

package platform

import (
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

type windowsServiceEvidence struct {
	account string
	binary  string
	running bool
}
type windowsProbe struct {
	service   func(string) (windowsServiceEvidence, error)
	security  func(string, windows.SE_OBJECT_TYPE) (*windows.SECURITY_DESCRIPTOR, error)
	lookupSID func(string) (*windows.SID, error)
}

var nativeWindowsProbe = windowsProbe{
	service: func(name string) (windowsServiceEvidence, error) {
		m, err := mgr.Connect()
		if err != nil {
			return windowsServiceEvidence{}, err
		}
		defer m.Disconnect()
		service, err := m.OpenService(name)
		if err != nil {
			return windowsServiceEvidence{}, err
		}
		defer service.Close()
		cfg, err := service.Config()
		if err != nil {
			return windowsServiceEvidence{}, err
		}
		status, err := service.Query()
		if err != nil {
			return windowsServiceEvidence{}, err
		}
		return windowsServiceEvidence{account: cfg.ServiceStartName, binary: cfg.BinaryPathName, running: status.State == svc.Running}, nil
	},
	security: func(name string, kind windows.SE_OBJECT_TYPE) (*windows.SECURITY_DESCRIPTOR, error) {
		return windows.GetNamedSecurityInfo(name, kind, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	},
	lookupSID: func(name string) (*windows.SID, error) {
		sid, _, _, err := windows.LookupSID("", name)
		return sid, err
	},
}

func strictDACL(sd *windows.SECURITY_DESCRIPTOR, principals []*windows.SID) bool {
	if sd == nil {
		return false
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil {
		return false
	}
	system, _ := windows.StringToSid("S-1-5-18")
	admin, _ := windows.StringToSid("S-1-5-32-544")
	if !owner.Equals(system) && !owner.Equals(admin) {
		return false
	}
	acl, _, err := sd.DACL()
	if err != nil || acl == nil || acl.AceCount == 0 {
		return false
	}
	allowed := map[string]bool{}
	for i := uint32(0); i < uint32(acl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(acl, i, &ace) != nil || ace == nil {
			return false
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE && ace.Header.AceType != windows.ACCESS_DENIED_ACE_TYPE {
			return false
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		authorized := sid.Equals(system) || sid.Equals(admin)
		for _, p := range principals {
			authorized = authorized || sid.Equals(p)
		}
		if !authorized {
			return false
		}
		if ace.Header.AceType == windows.ACCESS_ALLOWED_ACE_TYPE {
			allowed[sid.String()] = true
		}
	}
	for _, p := range principals {
		if !allowed[p.String()] {
			return false
		}
	}
	return true
}
func inspect(cfg Config) (Report, error) { return inspectWindows(cfg, nativeWindowsProbe) }
func inspectWindows(cfg Config, probe windowsProbe) (Report, error) {
	report := Report{Platform: runtime.GOOS}
	if err := cfg.Principals.validate(); err != nil {
		return report, err
	}
	principals := make([]*windows.SID, 0, 3)
	for _, value := range []string{cfg.Principals.Broker, cfg.Principals.Controller, cfg.Principals.Worker} {
		sid, err := windows.StringToSid(value)
		if err != nil {
			return report, fmt.Errorf("%w: invalid SID: %v", ErrInvalid, err)
		}
		for _, other := range principals {
			if sid.Equals(other) {
				return report, ErrInvalid
			}
		}
		principals = append(principals, sid)
	}
	// Parsing three syntactically distinct SID strings does not establish that
	// the controller and worker are provisioned native OS principals or that
	// they cannot impersonate the broker. Do not report principal verification
	// before an independently attested account/token and group review exists.
	report.PrincipalsVerified = false
	const prefix = `\\.\pipe\`
	if !strings.HasPrefix(cfg.Endpoint, prefix) {
		return report, ErrInvalid
	}
	suffix := strings.TrimPrefix(cfg.Endpoint, prefix)
	if len(suffix) == 0 || len(suffix) > 128 {
		return report, ErrInvalid
	}
	for _, r := range suffix {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-') {
			return report, ErrInvalid
		}
	}
	if cfg.ServiceDefinition == "" || cfg.HelperPath == "" {
		return report, ErrUnprovisioned
	}
	evidence, err := probe.service(cfg.ServiceDefinition)
	if err != nil || !evidence.running {
		return report, ErrUnprovisioned
	}
	serviceSID, err := probe.lookupSID(evidence.account)
	if err != nil || !serviceSID.Equals(principals[0]) {
		return report, ErrUnprovisioned
	}
	binary := strings.Trim(evidence.binary, "\"")
	if !strings.EqualFold(filepath.Clean(binary), filepath.Clean(cfg.HelperPath)) {
		return report, ErrUnprovisioned
	}
	// The worker SID must NEVER be admitted by the broker service or pipe
	// ACL. Only SYSTEM, Administrators, broker and trusted controller may
	// appear as authorized ACL principals. Including the worker here would
	// turn an otherwise distinct SID into a privileged broker caller.
	servicePrincipals := principals[:2]
	descriptor, err := probe.security(cfg.ServiceDefinition, windows.SE_SERVICE)
	if err != nil || !strictDACL(descriptor, servicePrincipals) {
		return report, ErrUnprovisioned
	}
	report.ServiceVerified = true
	endpointDescriptor, err := probe.security(cfg.Endpoint, windows.SE_KERNEL_OBJECT)
	if err != nil || !strictDACL(endpointDescriptor, servicePrincipals) {
		return report, ErrUnprovisioned
	}
	report.EndpointVerified = true
	return report, ErrUnprovisioned
}
